/**
 * R25 OR-B: one normalized news service — provider adapters → canonical
 * relevance → stable dedupe → newest-first pages.
 *
 * Diagnosis that shaped this (C/R25/REPORTS/news.md): the old view asked
 * GDELT for "bitcoin sourcelang:english" over 7 days and kept only rows whose
 * HEADLINE matched /bitcoin|btc/. On 2026-12-21 GDELT answered 23 rows for
 * that query (its index is thin for this period, not capped: maxrecords was
 * 250) and the headline rule kept 4 — the four 4–6-day-old rows the owner saw.
 * GDELT also refuses this host for long stretches (HTTP 429 "one every 5
 * seconds" even at ≥ 8 s spacing, other local backends share the IP).
 *
 * What changed:
 *  - Canonical subjects with aliases: unambiguous aliases (Bitcoin, BTC,
 *    Solana, AAPL) count on their own; ambiguous ones (SOL, Apple, Meta,
 *    Amazon) count only with a context word in the same headline.
 *  - Relevance = headline (alias in the title) · tagged (publisher filed it
 *    under the asset's tag) · mentions (GDELT found the asset in the article
 *    text AND the publisher is a specialist in that market) — anything else
 *    is dropped. The level travels with the row; the view labels it.
 *  - One GDELT query per subject, OR'd aliases, 30-day window, newest first,
 *    cached raw on disk 3 h so the relevance rules apply without re-asking.
 *  - Publisher RSS adapter (headline + link + pubDate only): feeds are fixed
 *    here. OFF by default; NEWS_PERSONAL_USE=1 (owner-approved private personal
 *    use, R26) enables the feeds whose terms permit that, NEWS_RSS_FEEDS names
 *    others explicitly (docs/ANALYSIS_DATA_SOURCES.md §4).
 *  - Times: `publishedAt` only when the publisher states it (RSS pubDate);
 *    GDELT's `seendate` is the time GDELT first saw the URL and is sent as
 *    `seenAt`; `retrievedAt` is when this server read the provider.
 *  - Untrusted input: tags/entities stripped, lengths capped, http(s) links
 *    only, feed bodies capped at 2 MB, feed hosts allow-listed (no redirect
 *    to another host is followed), nothing rendered as HTML.
 */
import { createHash } from "node:crypto";
import { SourceError, type Fetcher } from "./sourceCache";

export type Relevance = "headline" | "tagged" | "mentions";
export type MarketKind = "crypto" | "equity";

export interface NewsSubject {
  key: string;
  name: string;
  market: MarketKind;
  /** GDELT DOC query (aliases OR'd). */
  gdeltQuery: string;
  /** A headline naming the asset on its own. */
  strong: RegExp;
  /** Ambiguous aliases: count only when `context` also matches the headline. */
  weak?: RegExp;
  context?: RegExp;
  /** Publisher tag feeds keyed by feed id (e.g. Cointelegraph's per-tag RSS). */
  tagFeeds?: Readonly<Record<string, string>>;
  wikipedia?: string;
}

const CRYPTO_CONTEXT = /\b(price|token|crypto|coin|network|blockchain|etf|staking|validator|memecoin|defi|rally|surge|slump|traders?)\b/i;
const EQUITY_CONTEXT = /\b(shares?|stock|earnings|revenue|profit|investors?|analysts?|ceo|iphone|ipad|mac|app store|antitrust|lawsuit|nasdaq|market cap|guidance|quarter|dividend|buyback|inc\.?|corp\.?)\b/i;

export const NEWS_SUBJECTS: Readonly<Record<string, NewsSubject>> = Object.freeze({
  BTC: { key: "BTC", name: "Bitcoin", market: "crypto", gdeltQuery: "(bitcoin OR btc) sourcelang:english",
    strong: /\b(bitcoin|btc)\b/i, tagFeeds: { cointelegraph: "https://cointelegraph.com/rss/tag/bitcoin" }, wikipedia: "Bitcoin" },
  ETH: { key: "ETH", name: "Ether", market: "crypto", gdeltQuery: "(ethereum OR ether) sourcelang:english",
    strong: /\b(ethereum|eth)\b/i, weak: /\bether\b/i, context: CRYPTO_CONTEXT,
    tagFeeds: { cointelegraph: "https://cointelegraph.com/rss/tag/ethereum" }, wikipedia: "Ethereum" },
  SOL: { key: "SOL", name: "Solana", market: "crypto", gdeltQuery: "solana sourcelang:english",
    strong: /\bsolana\b|\$SOL\b/i, weak: /\bSOL\b/, context: CRYPTO_CONTEXT,
    tagFeeds: { cointelegraph: "https://cointelegraph.com/rss/tag/solana" }, wikipedia: "Solana_(blockchain_platform)" },
  // Equities: GDELT headlines next to the SEC filings feed. Curated because most company names are ordinary words.
  AAPL: { key: "AAPL", name: "Apple", market: "equity", gdeltQuery: "(\"apple inc\" OR aapl OR \"apple shares\" OR \"apple stock\" OR iphone OR \"tim cook\") sourcelang:english",
    strong: /\b(aapl|apple inc\.?|tim cook)\b/i, weak: /\bapple'?s?\b/i, context: EQUITY_CONTEXT },
  MSFT: { key: "MSFT", name: "Microsoft", market: "equity", gdeltQuery: "(microsoft OR msft) sourcelang:english", strong: /\b(microsoft|msft)\b/i },
  NVDA: { key: "NVDA", name: "Nvidia", market: "equity", gdeltQuery: "(nvidia OR nvda) sourcelang:english", strong: /\b(nvidia|nvda)\b/i },
  TSLA: { key: "TSLA", name: "Tesla", market: "equity", gdeltQuery: "(\"tesla inc\" OR tsla OR \"tesla shares\" OR \"tesla stock\") sourcelang:english",
    strong: /\b(tsla|tesla inc\.?)\b/i, weak: /\btesla'?s?\b/i, context: /\b(shares?|stock|earnings|deliveries|musk|ev|cybertruck|robotaxi|investors?|analysts?|sales)\b/i },
  AMZN: { key: "AMZN", name: "Amazon", market: "equity", gdeltQuery: "(\"amazon.com\" OR amzn OR \"amazon shares\" OR \"amazon stock\" OR \"amazon web services\") sourcelang:english",
    strong: /\b(amzn|amazon\.com|amazon web services|aws)\b/i, weak: /\bamazon'?s?\b/i, context: EQUITY_CONTEXT },
  META: { key: "META", name: "Meta Platforms", market: "equity", gdeltQuery: "(\"meta platforms\" OR zuckerberg OR \"meta shares\" OR \"meta stock\") sourcelang:english",
    strong: /\b(meta platforms|zuckerberg)\b/i, weak: /\bmeta'?s?\b/i, context: /\b(facebook|instagram|whatsapp|threads|shares?|stock|earnings|ads?|investors?|analysts?|ai)\b/i },
});

/** Publishers specialised in the market: an article there that GDELT matched in its text counts as a "mention". */
const SPECIALIST_DOMAINS: Readonly<Record<MarketKind, ReadonlySet<string>>> = {
  crypto: new Set(["coindesk.com", "cointelegraph.com", "decrypt.co", "theblock.co", "newsbtc.com", "bitcoinmagazine.com", "cryptoslate.com",
    "cryptonews.com", "bitcoinist.com", "u.today", "beincrypto.com", "coingape.com", "ambcrypto.com", "dailyhodl.com", "cryptopolitan.com",
    "crypto.news", "coinpedia.org", "zycrypto.com", "blockworks.co", "dlnews.com", "protos.com", "coinjournal.net", "cryptobriefing.com",
    "thecryptobasic.com", "finbold.com", "coincentral.com", "investing.com", "fxstreet.com"]),
  // Equities: a body mention is too weak (every market wrap names Apple); headline only.
  equity: new Set(),
};

export function relevanceOf(subject: NewsSubject, title: string, domain: string | null, opts: { tagged?: boolean; bodyMatched?: boolean } = {}): Relevance | null {
  if (subject.strong.test(title)) return "headline";
  if (subject.weak && subject.context && subject.weak.test(title) && subject.context.test(title)) return "headline";
  if (opts.tagged) return "tagged";
  const d = domain ? domain.toLowerCase().replace(/^www\./, "") : null;
  if (opts.bodyMatched && d && SPECIALIST_DOMAINS[subject.market].has(d)) return "mentions";
  return null;
}

/** One provider row before relevance. */
export interface RawItem {
  provider: string;
  title: string;
  url: string;
  domain: string | null;
  publishedAt: string | null;
  seenAt: string | null;
  country: string | null;
  tagged?: boolean;
  bodyMatched?: boolean;
}

export interface NewsItem {
  id: string;
  title: string;
  url: string;
  domain: string | null;
  /** The time shown and sorted on: publishedAt when the publisher states it, else GDELT's first-seen time. */
  seen: string | null;
  timeKind: "published" | "first_seen" | null;
  publishedAt: string | null;
  seenAt: string | null;
  country: string | null;
  relevance: Relevance;
  providers: string[];
}

const MAX_TITLE = 300;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

/** Untrusted text → plain text: CDATA unwrapped, tags removed, entities decoded, whitespace collapsed, length capped. */
export function plainText(raw: string): string {
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  for (let i = 0; i < 2; i++) { // entity-encoded tags (&lt;b&gt;) become tags on the first decode, so strip twice
    s = s.replace(/<[^>]*>/g, " ").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*|#39);/gi, (m, e: string) => {
      const k = e.toLowerCase();
      if (k.startsWith("#x")) { const n = parseInt(k.slice(2), 16); return n > 31 && n < 0x10ffff ? String.fromCodePoint(n) : " "; }
      if (k.startsWith("#") && k !== "#39") { const n = parseInt(k.slice(1), 10); return n > 31 && n < 0x10ffff ? String.fromCodePoint(n) : " "; }
      return ENTITIES[k] ?? m;
    });
  }
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").replace(/ ([:?!,.;])/g, "$1").trim();
  return s.length > MAX_TITLE ? `${s.slice(0, MAX_TITLE - 1).trimEnd()}…` : s;
}

/** http(s) only, no credentials, ≤ 2 kB. */
export function safeLink(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = plainText(raw);
  if (s.length > 2048) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return u.toString();
  } catch { return null; }
}

/** Stable URL key: host without www, no fragment, no tracking parameters, no trailing slash or /amp suffix. */
export function urlKey(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|ref$|cmpid|ocid)/i.test(k)) u.searchParams.delete(k);
    const path = u.pathname.replace(/\/amp\/?$/i, "/").replace(/\/+$/, "");
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${path}${u.searchParams.toString() ? `?${u.searchParams.toString()}` : ""}`;
  } catch { return url; }
}

/** Title fingerprint: the same story syndicated under another URL. Lowercase letters/digits, first 12 words. */
export function titleKey(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 12).join(" ");
}

const time = (i: { publishedAt: string | null; seenAt: string | null }) => Date.parse(i.publishedAt ?? i.seenAt ?? "") || 0;
const RANK: Record<Relevance, number> = { headline: 3, tagged: 2, mentions: 1 };

/** Relevance filter + dedupe (URL key, then title fingerprint) + newest first. Rows without a usable time sort last. */
export function mergeNews(subject: NewsSubject, rows: RawItem[], cap = 200): NewsItem[] {
  const byKey = new Map<string, NewsItem>();
  const alias = new Map<string, string>(); // url/title key → canonical key
  for (const r of rows) {
    const relevance = relevanceOf(subject, r.title, r.domain, { tagged: r.tagged, bodyMatched: r.bodyMatched });
    if (!relevance) continue;
    const uk = `u:${urlKey(r.url)}`, tk = titleKey(r.title).length >= 12 ? `t:${titleKey(r.title)}` : null;
    const existing = alias.get(uk) ?? (tk ? alias.get(tk) : undefined);
    const cur = existing ? byKey.get(existing) : undefined;
    if (cur) {
      if (!cur.providers.includes(r.provider)) cur.providers.push(r.provider);
      if (RANK[relevance] > RANK[cur.relevance]) cur.relevance = relevance;
      if (!cur.publishedAt && r.publishedAt) { cur.publishedAt = r.publishedAt; cur.seen = r.publishedAt; cur.timeKind = "published"; cur.url = r.url; cur.title = r.title; }
      if (!cur.seenAt && r.seenAt) cur.seenAt = r.seenAt;
      alias.set(uk, existing!); if (tk) alias.set(tk, existing!);
      continue;
    }
    const id = createHash("sha1").update(uk).digest("hex").slice(0, 16);
    const item: NewsItem = { id, title: r.title, url: r.url, domain: r.domain, seen: r.publishedAt ?? r.seenAt,
      timeKind: r.publishedAt ? "published" : r.seenAt ? "first_seen" : null, publishedAt: r.publishedAt, seenAt: r.seenAt,
      country: r.country, relevance, providers: [r.provider] };
    byKey.set(uk, item); alias.set(uk, uk); if (tk) alias.set(tk, uk);
  }
  return [...byKey.values()].sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id)).slice(0, cap);
}

// ── Publisher RSS / Atom (off unless NEWS_RSS_FEEDS names the feed) ──────────

export interface RssFeedMeta {
  name: string; host: string;
  /** General feed per market (headline must name the asset). */
  general: Partial<Record<MarketKind, string>>;
  /** Per-symbol feed (equities): rows still need the asset in the headline. */
  symbolFeed?: (key: string) => string;
  terms: string;
  /**
   * "personal": terms permit private non-commercial display of the feed's headline + link; on only with NEWS_PERSONAL_USE=1.
   * "explicit": terms could not be confirmed or are stricter; on only when named in NEWS_RSS_FEEDS.
   */
  eligibility: "personal" | "explicit";
}

/** Hosts are the only ones ever requested. Terms read 2026-12-21 (docs/ANALYSIS_DATA_SOURCES.md §4). Memory-only, headline + link + date. */
export const RSS_FEEDS: Readonly<Record<string, RssFeedMeta>> = Object.freeze({
  cointelegraph: { name: "Cointelegraph", host: "cointelegraph.com", general: { crypto: "https://cointelegraph.com/rss" }, eligibility: "personal",
    terms: "Cointelegraph ToS (undated, read 2026-12-21): personal non-commercial use, quoting with clear attribution; no RSS clause; redistribution/scraping/pipelines and storing content restricted — headline + link only, memory cache, no storage" },
  decrypt: { name: "Decrypt", host: "decrypt.co", general: { crypto: "https://decrypt.co/feed" }, eligibility: "personal",
    terms: "Decrypt ToS (2020-10-12, read 2026-12-21): RSS feeds are part of the Services, \"used only in a noncommercial manner\"; no caching/archiving of Content — headline + link only, short in-memory TTL" },
  yahoo: { name: "Yahoo Finance", host: "feeds.finance.yahoo.com", general: {},
    symbolFeed: (k) => `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(k)}&region=US&lang=en-US`, eligibility: "personal",
    terms: "Yahoo ToS §2(o) (read 2026-12-21): RSS feed content may be displayed without modification; §2(e) no commercial use — headline + link shown as published, personal use only" },
  coindesk: { name: "CoinDesk", host: "www.coindesk.com", general: { crypto: "https://www.coindesk.com/arc/outboundfeeds/rss/" }, eligibility: "explicit",
    terms: "CoinDesk terms (effective 2026-10-30 per R25; not re-readable 2026-12-21 — site answered 429/security checkpoint): personal non-commercial; no republishing without written permission — explicit opt-in only" },
});

/**
 * Feeds the server may read. NEWS_PERSONAL_USE=1 (private personal use, default OFF) enables every "personal"-eligible feed;
 * NEWS_RSS_FEEDS=id,id names more (including "explicit" ones) and works without the flag.
 */
export function newsPersonalUse(env: Record<string, string | undefined>): boolean { return /^(1|true|yes|on)$/i.test((env.NEWS_PERSONAL_USE ?? "").trim()); }
export function enabledRssFeeds(env: Record<string, string | undefined>): string[] {
  const named = (env.NEWS_RSS_FEEDS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => s in RSS_FEEDS);
  const personal = newsPersonalUse(env) ? Object.keys(RSS_FEEDS).filter((id) => RSS_FEEDS[id]!.eligibility === "personal") : [];
  return [...new Set([...personal, ...named])];
}

const tagText = (block: string, tag: string): string | null => {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1]! : null;
};

/** RSS 2.0 `<item>` or Atom `<entry>` → raw rows (title, link, time). Descriptions and bodies are never read. */
export function parseFeed(xml: string, provider: string, tagged: boolean): RawItem[] {
  const out: RawItem[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  for (const b of blocks.slice(0, 200)) {
    const title = plainText(tagText(b, "title") ?? "");
    const href = b.match(/<link[^>]*\shref=["']([^"']+)["'][^>]*>/i)?.[1] ?? tagText(b, "link") ?? tagText(b, "guid");
    const url = safeLink(href);
    if (!title || !url) continue;
    const when = plainText(tagText(b, "pubDate") ?? tagText(b, "published") ?? tagText(b, "updated") ?? tagText(b, "dc:date") ?? "");
    const ms = Date.parse(when);
    out.push({ provider, title, url, domain: new URL(url).hostname.replace(/^www\./, ""),
      publishedAt: Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.000Z$/, "Z") : null, seenAt: null, country: null, tagged });
  }
  return out;
}

const FEED_MAX_BYTES = 2_000_000;

/**
 * R26-C7: the body read stops at `max` bytes, so a chunked answer without a
 * content-length cannot make this process buffer an unbounded feed first.
 * Null when the body is larger.
 */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) { const t = await res.text(); return Buffer.byteLength(t) > max ? null : t; }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** GET a feed from an allow-listed host: timeout, 2 MB cap (streamed), no cross-host redirect. */
export async function readFeed(fetcher: Fetcher, name: string, url: string, host: string, headers: Record<string, string>, timeoutMs = 12_000): Promise<string> {
  if (new URL(url).hostname !== host) throw new SourceError(`${name} feed is not on its allowed host`, "refused");
  let res: Response;
  try { res = await fetcher(url, { headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml", ...headers }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch { throw new SourceError(`${name} did not answer`, "unavailable"); }
  if (res.url && new URL(res.url).hostname !== host) throw new SourceError(`${name} redirected to another host`, "refused");
  if (res.status === 429) throw new SourceError(`${name} rate limit reached`, "rate_limited");
  if (!res.ok) throw new SourceError(`${name} answered HTTP ${res.status}`, "unavailable");
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > FEED_MAX_BYTES) throw new SourceError(`${name} feed is too large`, "malformed");
  const text = await readCapped(res, FEED_MAX_BYTES);
  if (text === null || text.length > FEED_MAX_BYTES) throw new SourceError(`${name} feed is too large`, "malformed");
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(text)) throw new SourceError(`${name} sent no feed`, "malformed");
  return text;
}

export interface NewsPage { offset: number; limit: number; total: number; nextOffset: number | null }

export function pageOf<T>(items: T[], offset: number, limit: number): { items: T[]; page: NewsPage } {
  const o = Math.max(0, Math.min(Number.isFinite(offset) ? Math.floor(offset) : 0, items.length));
  const l = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 25, 50));
  return { items: items.slice(o, o + l), page: { offset: o, limit: l, total: items.length, nextOffset: o + l < items.length ? o + l : null } };
}
