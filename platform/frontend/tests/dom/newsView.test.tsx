/**
 * R25 OR-B: the News view — a scannable headline list (time, publisher, link),
 * Load more appends the next server page without duplicates, stale and
 * partial-provider states are stated, an empty answer shows the server's
 * notice, and a covered stock offers Headlines next to its SEC filings.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { NewsView } from "@/components/analysis/NewsView";
import { clearSectionMemo } from "@/components/analysis/useSectionLoad";

const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const path = (id: string) => `GET /api/market/v1/analysis/news/${encodeURIComponent(id)}`;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
const art = (i: number, extra: Record<string, unknown> = {}) => ({ id: `a${i}`, title: `Bitcoin headline ${i}`, url: `https://pub${i % 3}.example/${i}`,
  domain: `pub${i % 3}.example`, seen: iso(i), timeKind: "first_seen", country: null, relevance: "headline", providers: ["gdelt"], ...extra });
const gdelt = (extra: Record<string, unknown> = {}) => ({ id: "gdelt", name: "GDELT Project", url: "https://www.gdeltproject.org/", attribution: "News index: The GDELT Project",
  licence: "GDELT", fetchedAt: iso(0), stale: false, note: null, error: null, ...extra });
const answer = (articles: unknown[], page: unknown, extra: Record<string, unknown> = {}) => ({ kind: "articles", contractVersion: "analysis.v1",
  subject: { entryId: "BTC", entryName: "Bitcoin", query: "q", market: "crypto" }, articles, page,
  coverage: [{ id: "gdelt", name: "GDELT Project", rows: 3, ok: true }], sources: [gdelt()], ...extra });

beforeEach(() => { resetBrowser(); clearSectionMemo(); });
after(closeBrowser);

test("headlines: time + publisher + link; Load more appends the next page once; exact time on hover", async () => {
  server.routes.set(path(BTC), (_b, url) => url.searchParams.get("offset") === "2"
    ? answer([art(2), art(1)], { offset: 2, limit: 2, total: 3, nextOffset: null })
    : answer([art(0), art(1, { relevance: "mentions" })], { offset: 0, limit: 2, total: 3, nextOffset: 2 }));
  render(<NewsView symbol={BTC} />);
  await settle(6);
  const link = screen.getByRole("link", { name: "Bitcoin headline 0" });
  assert.equal(link.getAttribute("href"), "https://pub0.example/0");
  assert.equal(link.getAttribute("target"), "_blank");
  assert.match(link.getAttribute("rel") ?? "", /noopener/);
  assert.ok(screen.getByText(/^3 headlines about Bitcoin/));
  assert.match(document.querySelector("[data-relevance=mentions] [data-news-meta]")?.textContent ?? "", /^pub1\.example · .* · named in the article$/);
  assert.ok(!document.body.textContent!.includes("China"), "GDELT's source country is not shown");
  const t = document.querySelector("time")!;
  assert.match(t.getAttribute("title") ?? "", /^First seen by GDELT \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  // R26 N3: a "first seen" time says so in the row itself (touch screens have no hover).
  assert.equal(t.querySelector("[data-time-kind]")?.textContent, "first seen");
  fireEvent.click(screen.getByRole("button", { name: "Load more (2 of 3)" }));
  await settle(6);
  assert.deepEqual([...document.querySelectorAll("[data-news-list] a")].map((a) => a.textContent), ["Bitcoin headline 0", "Bitcoin headline 1", "Bitcoin headline 2"]);
  // R26: on a phone each headline link is a 44px target (jsdom cannot measure it; the classes carry it).
  for (const a of document.querySelectorAll("[data-news-list] a")) {
    assert.match(a.className, /max-sm:min-h-\[44px\]/, "a headline link is a 44px touch target on a phone");
    assert.match(a.className, /max-sm:inline-flex/, "an inline link ignores min-height, so it is a flex box on a phone");
  }
  assert.equal(screen.queryByRole("button", { name: /Load more/ }), null);
  assert.equal(server.callsTo("offset=2").length, 1);
});

test("text mentions are opt-in: the count is stated and Include them reads scope=all", async () => {
  server.routes.set(path(BTC), (_b, url) => url.searchParams.get("scope") === "all"
    ? answer([art(0), art(1, { relevance: "mentions" })], { offset: 0, limit: 25, total: 2, nextOffset: null }, { scope: "all", mentions: 1 })
    : answer([art(0)], { offset: 0, limit: 25, total: 1, nextOffset: null }, { scope: "headline", mentions: 1 }));
  render(<NewsView symbol={BTC} />);
  await settle(6);
  assert.equal(document.querySelectorAll("[data-news-list] li").length, 1);
  assert.ok(screen.getByText(/1 more article from crypto specialist outlets name Bitcoin in the text/));
  fireEvent.click(screen.getByRole("button", { name: "Include them" }));
  await settle(6);
  assert.equal(document.querySelectorAll("[data-news-list] li").length, 2);
  assert.equal(server.callsTo("scope=all").length, 1);
  assert.equal(screen.queryByRole("button", { name: "Include them" }), null);
});

test("stale list and a failed provider are stated; titles render as text, never HTML", async () => {
  server.routes.set(path(BTC), () => answer([art(0, { title: "<img src=x onerror=alert(1)> Bitcoin" })], { offset: 0, limit: 25, total: 1, nextOffset: null }, {
    sources: [gdelt({ stale: true, note: "showing the list read 2026-12-21 06:00 UTC (refresh failed: GDELT rate limit reached)" }),
      { ...gdelt(), id: "rss:coindesk", name: "CoinDesk", error: "CoinDesk answered HTTP 503" }] }));
  render(<NewsView symbol={BTC} />);
  await settle(6);
  assert.ok(screen.getByText(/GDELT Project: showing the list read 2026-12-21 06:00 UTC/));
  assert.ok(screen.getByText(/Not included right now: CoinDesk/));
  assert.equal(document.querySelector("[data-news-list] img"), null);
  assert.ok(screen.getByText("<img src=x onerror=alert(1)> Bitcoin"));
});

test("empty: the server's notice, no list, no Load more", async () => {
  server.routes.set(path(BTC), () => answer([], { offset: 0, limit: 25, total: 0, nextOffset: null }, {
    notice: "GDELT is not answering this server right now (GDELT rate limit reached; next try after 07:45 UTC). No headlines are shown rather than old or invented ones.",
    coverage: [{ id: "gdelt", name: "GDELT Project", rows: 0, ok: false }] }));
  render(<NewsView symbol={BTC} />);
  await settle(6);
  assert.ok(screen.getByText(/next try after 07:45 UTC/));
  assert.equal(document.querySelector("[data-news-list]"), null);
  assert.equal(screen.queryByRole("button", { name: /Load more/ }), null);
});

test("covered stock: Headlines first (view=headlines), SEC filings one click away", async () => {
  server.routes.set(path(AAPL), (_b, url) => url.searchParams.get("view") === "headlines"
    ? answer([art(0, { title: "Apple shares climb on iPhone demand" })], { offset: 0, limit: 25, total: 1, nextOffset: null },
      { subject: { entryId: "AAPL", entryName: "Apple", query: "q", market: "equity" } })
    : { kind: "filings", name: "Apple Inc.", cik: "0000320193", fetchedAt: iso(0), stale: false, headlines: true,
      filings: [{ form: "10-K", filed: "2026-11-03", reportDate: "2026-09-26", description: null, items: null, url: "https://www.sec.gov/a" }] });
  render(<NewsView symbol={AAPL} />);
  await settle(8);
  assert.ok(screen.getByRole("link", { name: "Apple shares climb on iPhone demand" }));
  fireEvent.click(screen.getByRole("button", { name: "SEC filings" }));
  await settle(3);
  assert.ok(screen.getByRole("link", { name: "Annual report" }));
});
