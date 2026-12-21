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
  assert.deepEqual(enabledRssFeeds({}), [], "default OFF");
  assert.deepEqual(enabledRssFeeds({ NEWS_PERSONAL_USE: "0" }), []);
  assert.deepEqual(enabledRssFeeds({ NEWS_PERSONAL_USE: "1" }), ["cointelegraph", "decrypt", "yahoo"], "personal use: eligible feeds only, CoinDesk stays explicit");
  assert.deepEqual(enabledRssFeeds({ NEWS_PERSONAL_USE: "true", NEWS_RSS_FEEDS: "coindesk" }), ["cointelegraph", "decrypt", "yahoo", "coindesk"]);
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
  const ns = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, hostGapMs: 0, retryBackoffMs: [0, 0], env: { NEWS_RSS_FEEDS: "coindesk" } });
  const a = await ns.news("BTC", "Bitcoin", { limit: 2, scope: "all" });
  assert.deepEqual(a.articles.map((x) => x.title), ["Bitcoin miners capitulate", "Bitcoin price holds 45K"]);
  assert.deepEqual(a.page, { offset: 0, limit: 2, total: 3, nextOffset: 2 });
  assert.equal((await ns.news("BTC", "Bitcoin", { offset: 2, scope: "all" })).articles[0]!.relevance, "mentions");
  const narrow = await ns.news("BTC", "Bitcoin");
  assert.deepEqual([narrow.page.total, narrow.mentions, narrow.scope], [2, 1, "headline"], "text mentions are opt-in, counted");
  assert.deepEqual(a.coverage.map(({ health: _h, ...c }) => c), [{ id: "gdelt", name: "GDELT Project", rows: 2, ok: true }, { id: "rss:coindesk", name: "CoinDesk", rows: 1, ok: true }]);
  assert.equal(a.personalUse, false);

  feedDown = true;
  const ns2 = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, hostGapMs: 0, retryBackoffMs: [0, 0], env: { NEWS_RSS_FEEDS: "coindesk" } });
  const b = await ns2.news("BTC", "Bitcoin");
  assert.equal(b.page.total, 1);
  assert.match(b.sources.find((s) => s.id === "rss:coindesk")!.error ?? "", /HTTP 503/);
  assert.equal(b.notice, undefined);

  feedDown = false; gdeltDown = true;
  const ns3 = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21, 8), minGapMs: 0, hostGapMs: 0, retryBackoffMs: [0, 0], env: { NEWS_RSS_FEEDS: "coindesk" } });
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

const item = (t: string, l: string, d: string) => `<item><title>${t}</title><link>${l}</link><pubDate>${d}</pubDate><description>FULL BODY TEXT never stored</description></item>`;
const NOW = Date.UTC(2026, 11, 21, 16);

test("personal-use mode: eligible feeds read per asset (BTC tag+general, AAPL symbol feed), headline+link+time only, health in coverage", async () => {
  const seen: string[] = [];
  const fetcher: Fetcher = async (url) => {
    seen.push(url);
    if (url.includes("gdeltproject")) return json({ articles: [] });
    if (url === "https://cointelegraph.com/rss/tag/bitcoin") return xml(`<rss>${item("Tagged: miners hold", "https://cointelegraph.com/news/a", "Mon, 21 Dec 2026 15:00:00 +0000")}</rss>`);
    if (url === "https://cointelegraph.com/rss") return xml(`<rss>${item("Bitcoin tops 90K", "https://cointelegraph.com/news/b", "Mon, 21 Dec 2026 14:00:00 +0000")}${item("Altcoin season", "https://cointelegraph.com/news/c", "Mon, 21 Dec 2026 13:00:00 +0000")}</rss>`);
    if (url === "https://decrypt.co/feed") return xml(`<rss>${item("Bitcoin ETF inflows", "https://decrypt.co/1", "Mon, 21 Dec 2026 12:00:00 +0000")}</rss>`);
    if (url.startsWith("https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL")) return xml(`<rss>${item("Apple shares rise on iPhone demand", "https://finance.yahoo.com/x?.tsrc=rss", "Mon, 21 Dec 2026 15:30:00 +0000")}${item("Stock markets firmer on AI recovery", "https://finance.yahoo.com/y", "Mon, 21 Dec 2026 15:40:00 +0000")}</rss>`);
    return new Response("no", { status: 404 });
  };
  const env = { NEWS_PERSONAL_USE: "1" };
  const ns = createNewsSocial({ fetcher, now: () => NOW, minGapMs: 0, hostGapMs: 0, retryBackoffMs: [0, 0], env });
  const btc = await ns.news("BTC", "Bitcoin");
  assert.deepEqual(btc.articles.map((a) => a.title), ["Tagged: miners hold", "Bitcoin tops 90K", "Bitcoin ETF inflows"], "off-topic general-feed rows dropped");
  assert.equal(btc.personalUse, true);
  assert.deepEqual(btc.coverage.map((c) => [c.id, c.rows, c.ok]), [["gdelt", 0, true], ["rss:cointelegraph", 2, true], ["rss:decrypt", 1, true]]);
  assert.equal(btc.coverage[1]!.health.lastOkAt, "2026-12-21T16:00:00Z");
  assert.equal(btc.coverage[1]!.health.nextRetryAt, null);
  assert.ok(btc.articles.every((a) => a.timeKind === "published" && a.publishedAt && a.domain));
  assert.ok(!JSON.stringify(btc).includes("FULL BODY"), "no body text kept");
  assert.ok(!seen.some((u) => u.includes("yahoo")), "equity feed not asked for crypto");
  const aapl = await ns.news("AAPL", "AAPL");
  assert.deepEqual(aapl.articles.map((a) => a.title), ["Apple shares rise on iPhone demand"], "market wrap in the symbol feed is not forced relevant");
  assert.ok(aapl.coverage.some((c) => c.id === "rss:yahoo" && c.rows === 1));
  assert.ok(!seen.some((u) => u.includes("coindesk")), "CoinDesk needs an explicit opt-in");
  const n = seen.length; await ns.news("BTC", "Bitcoin"); assert.equal(seen.length, n, "second read is served from the TTL cache");
});

test("forced failures: transient 503 is retried with backoff, 429 is not; GDELT down + feeds down → honest notice with next retry; fallback keeps rows", async () => {
  const calls: Record<string, number> = {};
  let mode: "flaky" | "allDown" | "feedDown" = "flaky";
  const fetcher: Fetcher = async (url) => {
    calls[url] = (calls[url] ?? 0) + 1;
    if (url.includes("gdeltproject")) return mode === "allDown" ? new Response("slow", { status: 429 }) : json({ articles: [{ url: "https://newsbtc.com/a", title: "Bitcoin steadies", seendate: "20261221T061500Z", domain: "newsbtc.com" }] });
    if (url.includes("decrypt.co")) return mode === "flaky" && calls[url]! < 3 ? new Response("x", { status: 503 }) : mode === "flaky" ? xml(`<rss>${item("Bitcoin ETF inflows", "https://decrypt.co/1", "Mon, 21 Dec 2026 12:00:00 +0000")}</rss>`) : new Response("x", { status: 503 });
    return new Response("slow", { status: 429 }); // cointelegraph rate limited
  };
  const mk = () => createNewsSocial({ fetcher, now: () => NOW, minGapMs: 0, hostGapMs: 0, retryBackoffMs: [0, 0], env: { NEWS_PERSONAL_USE: "1" } });
  const a = await mk().news("BTC", "Bitcoin");
  assert.equal(calls["https://decrypt.co/feed"], 3, "two retries then success");
  assert.equal(calls["https://cointelegraph.com/rss"], 1, "429 is not retried");
  assert.deepEqual(a.articles.map((x) => x.title).sort(), ["Bitcoin ETF inflows", "Bitcoin steadies"], "GDELT + the healthy feed still answer");
  const ct = a.coverage.find((c) => c.id === "rss:cointelegraph")!;
  assert.equal(ct.ok, false);
  assert.match(ct.health.lastError ?? "", /rate limit/);
  assert.equal(ct.health.consecutiveFailures, 1);
  assert.equal(ct.health.nextRetryAt, "2026-12-21T16:15:00Z");

  mode = "allDown";
  const ns = mk();
  const b = await ns.news("BTC", "Bitcoin");
  assert.equal(b.articles.length, 0);
  assert.match(b.notice ?? "", /No headlines are shown rather than old or invented ones/);
  assert.ok(b.coverage.every((c) => !c.ok && c.health.nextRetryAt));
  const again = (calls["https://decrypt.co/feed"] ?? 0); await ns.news("BTC", "Bitcoin");
  assert.equal(calls["https://decrypt.co/feed"], again, "no new request during the back-off window");
});

test("per-host rate limit: requests to one publisher host are spaced; different hosts are independent", async () => {
  const sleeps: number[] = [];
  const fetcher: Fetcher = async (url) => url.includes("gdeltproject") ? json({ articles: [] }) : xml("<rss></rss>");
  const ns = createNewsSocial({ fetcher, now: () => NOW, minGapMs: 0, hostGapMs: 4_000, retryBackoffMs: [], sleep: async (ms) => { sleeps.push(ms); }, env: { NEWS_PERSONAL_USE: "1" } });
  await ns.news("BTC", "Bitcoin"); // cointelegraph: tag + general (same host) → second waits; decrypt first on its host
  assert.deepEqual(sleeps, [4_000]);
});

test("R26-C7: a chunked feed without content-length is cut at the cap, not buffered whole", async () => {
  let pulled = 0;
  const chunk = new TextEncoder().encode("x".repeat(500_000));
  const body = new ReadableStream<Uint8Array>({ pull(c) { pulled += 1; if (pulled > 40) c.close(); else c.enqueue(chunk); } });
  const chunked: Fetcher = async () => new Response(body, { status: 200, headers: { "content-type": "application/rss+xml" } });
  await assert.rejects(readFeed(chunked, "X", "https://good.example/feed", "good.example", {}), /too large/);
  assert.ok(pulled <= 6, `stopped reading after the cap (pulled ${pulled} chunks of 0.5 MB)`);
  const small: Fetcher = async () => new Response(new Blob(["<rss><channel></channel></rss>"]).stream(), { status: 200 });
  assert.match(await readFeed(small, "X", "https://good.example/feed", "good.example", {}), /<rss>/);
});
