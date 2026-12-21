/** R25 OR-B: the normalized news service — relevance, dedupe, sanitising, feeds, pages, partial failure. No network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { NEWS_SUBJECTS, mergeNews, pageOf, parseFeed, plainText, readFeed, relevanceOf, safeLink, titleKey, urlKey, enabledRssFeeds, type RawItem } from "../src/analysis/newsService";
import { createNewsSocial } from "../src/analysis/newsSocial";
import { instrumentAnalysisRoutes } from "../src/api/routes/instrumentAnalysis";
import type { Fetcher } from "../src/analysis/sourceCache";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const xml = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/rss+xml" } });
const row = (p: Partial<RawItem>): RawItem => ({ provider: "gdelt", title: "t", url: "https://a.example/x", domain: "a.example", publishedAt: null, seenAt: null, country: null, ...p });

test("relevance: unambiguous aliases count alone; ambiguous ones (SOL, Apple) need context; specialist body mentions; else dropped", () => {
  const { BTC, SOL, AAPL } = NEWS_SUBJECTS;
  assert.equal(relevanceOf(BTC!, "BTC slides below $45K", "x.com"), "headline");
  assert.equal(relevanceOf(SOL!, "Solana validators vote", "x.com"), "headline");
  assert.equal(relevanceOf(SOL!, "SOL price jumps 8%", "x.com"), "headline");
  assert.equal(relevanceOf(SOL!, "Sol Republic headphones review", "x.com"), null, "SOL without crypto context is not Solana");
  assert.equal(relevanceOf(AAPL!, "Apple pie recipes for winter", "food.example"), null);
  assert.equal(relevanceOf(AAPL!, "Apple shares rise after iPhone sales beat", "x.com"), "headline");
  assert.equal(relevanceOf(AAPL!, "AAPL options activity", "x.com"), "headline");
  assert.equal(relevanceOf(BTC!, "Crypto market wrap", "www.coindesk.com", { bodyMatched: true }), "mentions");
  assert.equal(relevanceOf(BTC!, "The AI productivity drag", "businesstimes.com.sg", { bodyMatched: true }), null, "general outlet body mention dropped");
  assert.equal(relevanceOf(AAPL!, "Tech stocks wrap", "investing.com", { bodyMatched: true }), null, "equity: headline only");
  assert.equal(relevanceOf(SOL!, "Firedancer ships", "cointelegraph.com", { tagged: true }), "tagged");
});

test("sanitising: tags/entities/CDATA stripped, control chars gone, length capped; links http(s) only without credentials", () => {
  assert.equal(plainText("<![CDATA[Bitcoin <b>soars</b> &amp; &lt;script&gt;alert(1)&lt;/script&gt; ]]>"), "Bitcoin soars & alert(1)");
  assert.equal(plainText("a\u0000b"), "a b");
  assert.equal(plainText("x".repeat(400)).length, 300);
  assert.equal(safeLink("javascript:alert(1)"), null);
  assert.equal(safeLink("https://user:pw@evil.example/"), null);
  assert.equal(safeLink("data:text/html,hi"), null);
  assert.equal(safeLink("https://a.example/p?q=1&amp;r=2"), "https://a.example/p?q=1&r=2");
});

test("dedupe: same URL modulo www/utm/fragment/amp, or same headline elsewhere → one row, providers merged, publisher time preferred", () => {
  assert.equal(urlKey("https://www.A.example/p/amp/?utm_source=x#f"), urlKey("https://a.example/p"));
  assert.equal(titleKey("Bitcoin Falls: What Next?"), titleKey("bitcoin falls — what next"));
  const merged = mergeNews(NEWS_SUBJECTS.BTC!, [
    row({ title: "Bitcoin falls below 45K as miners sell", url: "https://www.a.example/p?utm_source=g", seenAt: "2026-12-20T10:00:00Z" }),
    row({ provider: "coindesk", title: "Bitcoin falls below 45K as miners sell", url: "https://a.example/p", publishedAt: "2026-12-20T09:40:00Z" }),
    row({ title: "Bitcoin falls below 45K as miners sell", url: "https://syndicated.example/q", seenAt: "2026-12-20T11:00:00Z" }),
    row({ title: "Bitcoin ETF flows turn positive", url: "https://b.example/1", seenAt: "2026-12-21T06:00:00Z" }),
    row({ title: "Unrelated", url: "https://c.example/1", seenAt: "2026-12-21T07:00:00Z" }),
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]!.title, "Bitcoin ETF flows turn positive", "newest first");
  assert.deepEqual(merged[1]!.providers, ["gdelt", "coindesk"]);
  assert.equal(merged[1]!.timeKind, "published");
  assert.equal(merged[1]!.seen, "2026-12-20T09:40:00Z");
  assert.equal(merged[0]!.timeKind, "first_seen");
});

test("pages: bounded limit, next offset, clamped offset", () => {
  const p = pageOf([1, 2, 3, 4, 5], 2, 2);
  assert.deepEqual(p, { items: [3, 4], page: { offset: 2, limit: 2, total: 5, nextOffset: 4 } });
  assert.equal(pageOf([1], 0, 999).page.limit, 50);
  assert.equal(pageOf([1, 2], 99, 10).page.nextOffset, null);
});

test("RSS/Atom parse reads title, link, time only; bad links dropped; nothing from descriptions", () => {
  const rss = `<?xml version="1.0"?><rss><channel><item><title><![CDATA[Solana hits record]]></title><link>https://cointelegraph.com/news/a</link>
    <pubDate>Mon, 21 Dec 2026 10:08:20 +0000</pubDate><description><![CDATA[<p>FULL BODY</p>]]></description></item>
    <item><title>bad</title><link>javascript:alert(1)</link></item></channel></rss>`;
  const items = parseFeed(rss, "cointelegraph", true);
  assert.equal(items.length, 1);
  assert.deepEqual({ ...items[0] }, { provider: "cointelegraph", title: "Solana hits record", url: "https://cointelegraph.com/news/a", domain: "cointelegraph.com",
    publishedAt: "2026-12-21T10:08:20Z", seenAt: null, country: null, tagged: true });
  assert.ok(!JSON.stringify(items).includes("FULL BODY"));
  const atom = `<feed><entry><title>Bitcoin Core 31.0 released</title><link rel="alternate" href="https://x.example/r"/><updated>2026-12-01T00:00:00Z</updated></entry></feed>`;
  assert.equal(parseFeed(atom, "x", false)[0]!.url, "https://x.example/r");
});

test("feed guard: only the allow-listed host, no cross-host redirect, size cap, must be a feed", async () => {
  const ok: Fetcher = async () => xml("<rss></rss>");
  await assert.rejects(readFeed(ok, "X", "https://evil.example/feed", "good.example", {}), /allowed host/);
  const redirected: Fetcher = async () => { const r = xml("<rss></rss>"); Object.defineProperty(r, "url", { value: "http://169.254.169.254/" }); return r; };
  await assert.rejects(readFeed(redirected, "X", "https://good.example/feed", "good.example", {}), /redirected/);
  await assert.rejects(readFeed(async () => xml("x".repeat(2_000_001)), "X", "https://good.example/feed", "good.example", {}), /too large/);
  await assert.rejects(readFeed(async () => xml("<html>login</html>"), "X", "https://good.example/feed", "good.example", {}), /no feed/);
  assert.deepEqual(enabledRssFeeds({}), [], "no publisher feed is on by default");
  assert.deepEqual(enabledRssFeeds({ NEWS_RSS_FEEDS: "coindesk, nope" }), ["coindesk"]);
});

test("service: GDELT + an enabled feed merge; a failing feed leaves GDELT rows and is reported; GDELT down + feed up still answers", async () => {
  const gdeltRows = { articles: [
    { url: "https://newsbtc.com/a", title: "Bitcoin price holds 45K", seendate: "20261221T061500Z", domain: "newsbtc.com" },
    { url: "https://coindesk.com/m", title: "Markets wrap", seendate: "20261221T050000Z", domain: "coindesk.com" },
    { url: "https://businesstimes.com.sg/x", title: "The AI productivity drag", seendate: "20261221T040000Z", domain: "businesstimes.com.sg" },
  ] };
  let feedDown = false, gdeltDown = false;
  const fetcher: Fetcher = async (url) => {
    if (url.includes("gdeltproject")) return gdeltDown ? new Response("Please limit requests", { status: 429 }) : json(gdeltRows);
    if (feedDown) return new Response("x", { status: 503 });
    return xml(`<rss><item><title>Bitcoin miners capitulate</title><link>https://www.coindesk.com/b</link><pubDate>Mon, 21 Dec 2026 07:00:00 +0000</pubDate></item></rss>`);
  };
  const ns = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, env: { NEWS_RSS_FEEDS: "coindesk" } });
  const a = await ns.news("BTC", "Bitcoin", { limit: 2, scope: "all" });
  assert.deepEqual(a.articles.map((x) => x.title), ["Bitcoin miners capitulate", "Bitcoin price holds 45K"]);
  assert.deepEqual(a.page, { offset: 0, limit: 2, total: 3, nextOffset: 2 });
  assert.equal((await ns.news("BTC", "Bitcoin", { offset: 2, scope: "all" })).articles[0]!.relevance, "mentions");
  const narrow = await ns.news("BTC", "Bitcoin");
  assert.deepEqual([narrow.page.total, narrow.mentions, narrow.scope], [2, 1, "headline"], "text mentions are opt-in, counted");
  assert.deepEqual(a.coverage, [{ id: "gdelt", name: "GDELT Project", rows: 2, ok: true }, { id: "rss:coindesk", name: "CoinDesk", rows: 1, ok: true }]);

  feedDown = true;
  const ns2 = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, env: { NEWS_RSS_FEEDS: "coindesk" } });
  const b = await ns2.news("BTC", "Bitcoin");
  assert.equal(b.page.total, 1);
  assert.match(b.sources.find((s) => s.id === "rss:coindesk")!.error ?? "", /HTTP 503/);
  assert.equal(b.notice, undefined);

  feedDown = false; gdeltDown = true;
  const ns3 = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, env: { NEWS_RSS_FEEDS: "coindesk" } });
  const c = await ns3.news("BTC", "Bitcoin");
  assert.equal(c.page.total, 1);
  assert.match(c.sources[0]!.error ?? "", /rate limit/);
  assert.equal(c.coverage[0]!.ok, false);
});

test("route: stock filings say whether headlines exist; view=headlines answers GDELT rows for AAPL; uncovered ticker refused", async () => {
  const fetcher: Fetcher = async (url) => url.includes("gdeltproject")
    ? json({ articles: [{ url: "https://r.example/1", title: "Apple shares climb on iPhone demand", seendate: "20261221T061500Z", domain: "r.example" },
      { url: "https://r.example/2", title: "Apple crumble at the county fair", seendate: "20261221T051500Z", domain: "r.example" }] })
    : new Response("no", { status: 404 });
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ fetcher, env: {} }));
  const res = await app.inject({ url: `/api/market/v1/analysis/news/${encodeURIComponent("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash")}?view=headlines` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { kind: string; subject: { entryName: string; market: string }; articles: Array<{ title: string }> };
  assert.equal(body.kind, "articles");
  assert.equal(body.subject.entryName, "Apple");
  assert.deepEqual(body.articles.map((a) => a.title), ["Apple shares climb on iPhone demand"]);
  const none = await app.inject({ url: `/api/market/v1/analysis/news/${encodeURIComponent("instrument:v1:NYSE:stock:KO:USD:USD:cash")}?view=headlines` });
  assert.equal(none.statusCode, 422);
  await app.close();
});
