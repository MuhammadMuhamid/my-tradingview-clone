/**
 * R23 §4: the instrument analysis workspace — entry from the chart's
 * Technicals panel, the watchlist details and a Screener row; Back to the
 * origin; only the sections a market type can have; nothing read for a
 * section that is not open; the asset/filings/derivatives sections render
 * the server's answer, including its refusal.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactNode } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import { providerSymbolOf } from "./harness/market";
import AnalysisPage from "@/app/analysis/page";
import { TechnicalsPanel } from "@/components/tv/TechnicalsPanel";
import { WatchlistDetails } from "@/components/tv/WatchlistDetails";
import { RowDetail } from "@/components/scanner/RowDetail";
import { analysisHref, parseAnalysisLink, rememberAnalysisOrigin } from "@/lib/analysis/workspace";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";
import { clearSeasonalityMemo } from "@/components/analysis/SeasonalityView";
import { clearSectionMemo } from "@/components/analysis/useSectionLoad";
import type { ScreenerRow } from "@/lib/scanner/types";

const D = 86_400_000;
const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const DOGE = "instrument:v1:COINBASE:spot:DOGE:USD:USD:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const path = (kind: string, id: string) => `GET /api/market/v1/analysis/${kind}/${encodeURIComponent(id)}`;
const back: string[] = [];
const ROUTER = { back: () => back.push("back"), push: () => {}, replace: () => {}, refresh: () => {}, prefetch: () => {}, forward: () => {} };

beforeEach(() => {
  resetBrowser();
  clearTechnicalsMemo(); clearSeasonalityMemo(); clearSectionMemo();
  back.length = 0;
  for (const id of [BTC, DOGE, AAPL, EURUSD]) server.setCandles(providerSymbolOf(id)!, "1d", compactSeries(1200, { intervalMs: D, base: 100 }));
  server.routes.set(path("crypto", BTC), () => ({
    contractVersion: "analysis.v1", instrumentId: BTC,
    identity: { ok: true, entryId: "BTC", entryName: "Bitcoin", definition: "Spot holdings of bitcoin.", mappingVersion: "TS_UNDERLYING_IDENTITY_V1",
      venueId: "COINBASE", baseAsset: "BTC", coingeckoId: "bitcoin", evidence: "fixture" },
    facts: [
      { key: "market_cap", label: "Market capitalization", value: 935_321_911_330, unit: "USD", source: "CoinGecko", asOf: "2026-12-20T14:25:54.000Z" },
      { key: "dominance", label: "Market-cap dominance", value: null, unit: "%", source: "CoinGecko", asOf: null, reason: "CoinGecko rate limit reached" },
    ],
    series: { marketCap: { unit: "USD", source: "CoinGecko", points: [[Date.UTC(2026, 0, 1), 1e12], [Date.UTC(2026, 11, 1), 9e11]] }, tvl: null },
    sources: [{ name: "CoinGecko", url: "https://www.coingecko.com/en/coins/bitcoin", attribution: "Powered by CoinGecko", fetchedAt: "2026-12-20T14:30:00.000Z", stale: false, note: null, error: null }],
  }));
  server.routes.set(path("crypto", DOGE), () => new Response(JSON.stringify({ code: "no_verified_identity",
    error: "No verified asset identity maps COINBASE's DOGE to a native asset. Facts are never matched by ticker." }), { status: 422 }));
  server.routes.set("GET /api/market/v1/compare", (_b, url) => ({
    base: url.searchParams.get("base"), type: "perpetual", errors: [{ providerId: "binance_usdm", error: "refused here" }],
    providers: [{ providerId: "kraken_futures", instruments: [{ identity: { canonicalId: "instrument:v1:KRAKEN_FUTURES:perpetual:BTC:USD:USD:perpetual",
      venueId: "KRAKEN_FUTURES", instrumentType: "perpetual", baseAsset: "BTC", quoteAsset: "USD", settlementAsset: "USD", series: { kind: "perpetual" } },
      listing: { providerId: "kraken_futures", providerSymbol: "PF_XBTUSD", status: "active" } }],
    observations: [{ canonicalInstrumentId: "instrument:v1:KRAKEN_FUTURES:perpetual:BTC:USD:USD:perpetual", providerSymbol: "PF_XBTUSD",
      observedAt: Date.UTC(2026, 11, 20, 14), prices: { mark: 46500, index: 46480 }, funding: { rate: 0.0001, intervalMs: 3_600_000, nextFundingAt: null },
      openInterest: { value: 1234, unit: "base" }, volume24h: null, basis: { absolute: 20, rate: 20 / 46480, mark: 46500, index: 46480 }, liquidation: null }] }],
  }));
  server.routes.set(path("filings", AAPL), () => ({
    contractVersion: "analysis.v1", instrumentId: AAPL,
    identity: { ok: true, cik: "0000320193", name: "Apple Inc.", ticker: "AAPL", venueId: "NASDAQ", exchange: "Nasdaq", fiscalYearEnd: "0925", cikSource: "bundled_seed" },
    overview: { years: [{ periodEnd: "2026-09-26", values: {
      revenue: { value: 478_834_000_000, periodEnd: "2026-09-26", periodStart: "2025-09-28", form: "10-K", filed: "2026-11-03", accession: "0000320193-26-000026", tag: "RevenueFromContractWithCustomerExcludingAssessedTax", unit: "USD", revised: false },
      epsDiluted: { value: 8.98, periodEnd: "2026-09-26", periodStart: "2025-09-28", form: "10-K", filed: "2026-11-03", accession: "0000320193-26-000026", tag: "EarningsPerShareDiluted", unit: "USD/shares", revised: false },
      netIncome: { value: 132_175_000_000, periodEnd: "2026-09-26", periodStart: "2025-09-28", form: "10-K/A", filed: "2026-12-01", accession: "0000320193-26-000030", tag: "NetIncomeLoss", unit: "USD", revised: true },
    }, derived: { grossMargin: 0.4878, operatingMargin: 0.33, netMargin: 0.276, freeCashFlow: 136e9, currentRatio: 1.02 } }],
    missing: [], sharesOutstanding: { value: 14_532_182_000, asOf: "2026-10-23", filed: "2026-11-03", form: "10-K" }, sharesNote: null,
    latestFiling: { form: "10-K/A", filed: "2026-12-01", accession: "0000320193-26-000030" } },
    source: { name: "SEC EDGAR", url: "https://www.sec.gov/", filingUrl: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000030/", fetchedAt: "2026-12-20T14:00:00.000Z", stale: false, note: null },
  }));
  server.routes.set(`GET /api/market/v1/corporate-actions/${encodeURIComponent(AAPL)}`, () => ({ actions: [] }));
});
after(closeBrowser);

function open(query: string): ReturnType<typeof render> {
  window.history.replaceState(null, "", `/analysis?${query}`);
  const Wrap = ({ children }: { children: ReactNode }) => (
    <AppRouterContext.Provider value={ROUTER as never}><AppRoute path="/analysis" query={query}>{children}</AppRoute></AppRouterContext.Provider>);
  return render(<Wrap><AnalysisPage /></Wrap>);
}
/*
 * R26 visual parity: like the reference, the workspace's pills list only the Fundamentals categories (and only on a
 * Fundamentals view); every view — Technicals, Seasonals, News included — is in the instrument view menu, which on
 * this page sits beside the title. `tabs()` is what the menu offers (the views of this listing, Chart excluded).
 */
const openMenu = () => { fireEvent.click(screen.getByRole("button", { name: /Instrument view/ })); return screen.getByRole("menu"); };
const tabs = () => {
  const labels = within(openMenu()).getAllByRole("menuitemradio").map((t) => t.textContent).filter((t) => t !== "Chart");
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  return labels;
};
/** Go to a view: its pill when one is shown, else the view menu. */
const go = (name: string) => {
  const pill = screen.queryByRole("tab", { name });
  if (pill) { fireEvent.click(pill); return; }
  fireEvent.click(within(openMenu()).getByRole("menuitemradio", { name }));
};
const activeView = () => screen.getByRole("button", { name: /Instrument view/ }).getAttribute("data-active-view");
// R25: the static identity check (no upstream read) is how the workspace decides what to offer; it is not a section read.
const analysisCalls = () => server.calls.filter((c) => /analysis\/(?!identity)|\/compare|corporate-actions/.test(c.path));

test("crypto spot: its sections; only the open one reads; Back returns to the chart", async () => {
  open(new URLSearchParams({ symbol: BTC, from: "chart", tf: "4h" }).toString());
  await settle(10);
  // R25: Bitcoin also has Network, Ownership (Coin Metrics Community), Social (Wikimedia attention) and News (GDELT).
  assert.deepEqual(tabs(), ["Financials", "Network", "Derivatives", "Ownership", "Social", "Technicals", "Seasonals", "News"]);
  assert.equal(activeView(), "technicals");
  assert.equal(screen.queryAllByRole("tab").length, 0, "an Analysis view shows no Fundamentals pills");
  assert.equal(within(screen.getByTestId("technicals-view")).getByRole("button", { name: "4 hours" }).getAttribute("aria-pressed"), "true",
    "the chart pane's timeframe opens Technicals");
  assert.deepEqual(analysisCalls(), [], "unopened sections read nothing");
  assert.equal(server.callsTo("interval=1d&limit=3700").length, 0, "no seasonality read until it is opened");
  const backLink = screen.getByRole("link", { name: "Back to Chart" });
  assert.equal(backLink.getAttribute("href"), "/chart");

  go("Financials");
  await settle(8);
  assert.deepEqual(screen.getAllByRole("tab").map((t) => t.textContent), ["Financials", "Network", "Derivatives", "Ownership", "Social"],
    "a Fundamentals view: its five categories as pills");
  assert.equal(screen.getByRole("tab", { name: "Financials" }).getAttribute("aria-selected"), "true");
  assert.equal(server.callsTo("/analysis/crypto/").length, 1);
  // R25: big-number summary (one fact per [data-fact]) + the history panels drawn by the shared chart.
  assert.match(document.querySelector('[data-fact="market_cap"]')!.textContent!, /935\.32\sB\s*USD/);
  assert.match(document.querySelector('[data-fact="dominance"]')!.textContent!, /rate limit/);
  assert.ok(screen.getByRole("link", { name: "Powered by CoinGecko" }));
  assert.ok(screen.getByRole("img", { name: /^Market capitalization, / }));

  go("Derivatives");
  await settle(8);
  assert.equal(server.callsTo("/compare?base=BTC&type=perpetual").length, 1, "underlying = the verified asset id");
  assert.equal(server.callsTo("/analysis/crypto/").length, 1, "the identity is reused, not re-read");
  const row = screen.getByRole("row", { name: /KRAKEN_FUTURES · PF_XBTUSD/ });
  assert.match(row.textContent!, /\+0\.0100% \/ 1h/);
  assert.match(row.textContent!, /1\.23 K BTC/);
  assert.match(screen.getByText(/Not reachable from this server/).textContent!, /binance_usdm/);
  assert.match(document.body.textContent!, /Contracts are not ownership of BTC · excluded by the Shariah screen · no trading here/);
  assert.equal(screen.queryAllByRole("button", { name: /buy|sell|order|trade/i }).length, 0, "nothing executable");

  go("Seasonals");
  await settle(10);
  assert.equal(server.callsTo("interval=1d&limit=3700").length, 1);
  // R25: the seasonal chart is the primary view; the month table is the second mode.
  assert.ok(screen.getByRole("img", { name: /^Seasonal performance/ }));
  assert.ok(screen.getByRole("group", { name: "Years shown" }));
  assert.ok(screen.getAllByRole("slider").length === 2, "a two-handle year range");
  assert.equal(screen.queryByRole("region", { name: "Monthly returns" }), null);
  fireEvent.click(screen.getByRole("button", { name: "table" }));
  const months = screen.getByRole("region", { name: "Monthly returns" });
  assert.equal(within(months).getAllByRole("columnheader").length, 14, "year + 12 months + year total");
  assert.ok(within(months).getByRole("rowheader", { name: "Median" }));
  assert.equal(server.callsTo("interval=1d&limit=3700").length, 1, "switching modes reads nothing");
  assert.equal(new URLSearchParams(window.location.search).get("section"), "seasonality", "the tab is kept in this page's URL only");
});

test("an unmapped crypto listing explains why there are no asset facts", async () => {
  open(new URLSearchParams({ symbol: DOGE, from: "watchlist", section: "asset" }).toString());
  await settle(8);
  assert.match(screen.getByText(/No verified asset identity/).textContent!, /never matched by ticker/);
  go("Derivatives");
  await settle(8);
  assert.match(document.body.textContent!, /Derivative context is shown only for a verified asset/);
  assert.equal(server.callsTo("/compare").length, 0, "no ticker-only comparison for an unverified asset");
  assert.equal(screen.getByRole("link", { name: "Back to Chart" }).getAttribute("href"), "/chart");
});

test("a U.S. stock: Financials instead of asset facts; valuation from a compatible price; Back to the Screener", async () => {
  open(new URLSearchParams({ symbol: AAPL, from: "screener" }).toString());
  await settle(8);
  assert.deepEqual(tabs(), ["Financials", "Technicals", "Seasonals", "News"], "News = the company's own SEC filings");
  assert.equal(screen.getByRole("link", { name: "Back to Screener" }).getAttribute("href"), "/screener");
  // R25 review T-1: a stock's Technicals read the split-adjusted series the chart draws, and say so.
  assert.ok(server.callsTo("adjustment=split").some((c) => /interval=1h|interval=1d/.test(c.path)), "ratings on split-adjusted bars");
  assert.equal(server.callsTo("adjustment=raw").filter((c) => /candles/.test(c.path)).length, 0, "never the raw series");
  assert.match(document.querySelector("[data-price-basis]")?.textContent ?? "", /Split-adjusted prices/);
  assert.equal(screen.getByRole("link", { name: "Open chart" }).getAttribute("href"),
    `/chart?source=scanner&symbol=${encodeURIComponent(AAPL)}`);
  go("Financials");
  await settle(12);
  // R25: identity line is compact; the CIK and confirmation sit behind the ⓘ.
  assert.match(document.body.textContent!, /Apple Inc\.\s?· AAPL on Nasdaq/);
  fireEvent.click(screen.getByRole("button", { name: "About how the company is identified" }));
  assert.match(document.body.textContent!, /SEC CIK 0000320193/);
  const revenue = screen.getByRole("rowheader", { name: "Revenue" }).closest("tr")!;
  assert.match(revenue.textContent!, /\$478\.83 B/);
  assert.match(within(revenue).getByText(/478\.83/).getAttribute("title")!, /10-K filed 2026-11-03/);
  assert.ok(screen.getByLabelText("revised"), "the amended figure is marked");
  assert.equal(server.callsTo("corporate-actions").length, 1, "split check before valuation");
  const pe = screen.getByText("P/E").parentElement!;
  assert.match(pe.textContent!, /\d+\.\d/);
  assert.doesNotMatch(document.body.textContent!, /Withheld: A split/);
});

test("a contract listing shows its own venue figures and never a code-matched comparison", async () => {
  const PERP = "instrument:v1:KRAKEN_FUTURES:perpetual:BTC:USD:USD:perpetual";
  server.routes.set(`GET /api/market/v1/derivatives/${encodeURIComponent(PERP)}`, () => ({
    contractVersion: "market.v1",
    instrument: { identity: { canonicalId: PERP, venueId: "KRAKEN_FUTURES", instrumentType: "perpetual", baseAsset: "BTC", quoteAsset: "USD",
      settlementAsset: "USD", series: { kind: "perpetual" } }, listing: { providerId: "kraken_futures", providerSymbol: "PF_XBTUSD", status: "active" } },
    observation: { canonicalInstrumentId: PERP, providerSymbol: "PF_XBTUSD", observedAt: Date.UTC(2026, 11, 20, 14), prices: { mark: 46500, index: 46480 },
      funding: null, openInterest: { value: 2606, unit: "base" }, volume24h: null, basis: { absolute: 20, rate: 20 / 46480, mark: 46500, index: 46480 }, liquidation: null },
    freshness: null, health: {},
  }));
  open(new URLSearchParams({ symbol: PERP, from: "chart", section: "derivatives" }).toString());
  await settle(8);
  assert.deepEqual(tabs(), ["Derivatives", "Technicals", "Seasonals"]);
  assert.ok(screen.getByRole("row", { name: /KRAKEN_FUTURES · PF_XBTUSD/ }));
  assert.equal(server.callsTo("/compare").length, 0);
  assert.equal(server.callsTo("/analysis/crypto/").length, 0);
  assert.match(document.body.textContent!, /never matched by contract code/);
});

test("FX: technicals and seasonality only — no fundamentals pretending to exist", async () => {
  open(new URLSearchParams({ symbol: EURUSD, from: "chart" }).toString());
  await settle(8);
  assert.deepEqual(tabs(), ["Technicals", "Seasonals"]);
});

test("a link without a market explains instead of guessing", async () => {
  open("symbol=");
  await settle(2);
  assert.match(document.body.textContent!, /does not name a market/);
});

test("Back is the browser's back when an entry link in this tab recorded the origin; else a link", async () => {
  window.history.replaceState(null, "", "/screener?view=mine");
  rememberAnalysisOrigin("screener");
  window.history.pushState(null, "", "/analysis");
  open(new URLSearchParams({ symbol: AAPL, from: "screener" }).toString());
  await settle(4);
  const link = screen.getByRole("link", { name: "Back to Screener" });
  assert.equal(link.getAttribute("href"), "/screener?view=mine", "the exact page that opened it");
  fireEvent.click(link);
  assert.deepEqual(back, ["back"]);
  // A different origin recorded (or none): a plain link, no history step.
  sessionStorage.clear();
  back.length = 0;
  open(new URLSearchParams({ symbol: BTC, from: "chart" }).toString());
  await settle(4);
  const plain = screen.getAllByRole("link", { name: "Back to Chart" }).at(-1)!;
  assert.equal(plain.getAttribute("href"), "/chart");
});

// ── entry points ──────────────────────────────────────────────────────────

test("entry: the chart's Technicals panel links to this pane's listing and timeframe", () => {
  render(<TechnicalsPanel symbol={BTC} interval="4h" />);
  const href = screen.getByRole("link", { name: "Full analysis" }).getAttribute("href")!;
  assert.equal(href, analysisHref(BTC, "chart", "4h"));
  assert.deepEqual(parseAnalysisLink(href.slice(href.indexOf("?"))), { symbol: BTC, from: "chart", timeframe: "4h", section: null });
});

test("entry: the watchlist details link the selected listing", () => {
  render(<WatchlistDetails qualifiedName="COINBASE:BTC/USD" longName="Bitcoin / US Dollar" ticker_="BTCUSD" base="BTC" quote="USD"
    venue="COINBASE" typeLabel="Spot" classLabel="Crypto" quote24h={null} market={{ label: "Open", tone: "open", detail: "" }}
    priceTick={0.01} daily={{ averageVolume30D: null, performance: null, unavailable: null }} onEdit={() => {}} onMenu={() => {}}
    analysisHref={analysisHref(BTC, "watchlist")} />);
  const href = screen.getByRole("link", { name: "Analysis for BTCUSD" }).getAttribute("href")!;
  assert.deepEqual(parseAnalysisLink(href.slice(href.indexOf("?")))?.from, "watchlist");
  assert.equal(parseAnalysisLink(href.slice(href.indexOf("?")))?.symbol, BTC);
});

test("entry: a Screener row links the same exact listing its Open Chart opens", () => {
  const row = {
    symbol: "SOL/USD", state: "ok", price: 100, change_24h_pct: 1, series: {}, errors: {}, score: null, empirical: null,
    strategy: null, mtf: {}, note: null, indicators: {},
    market: { exchange: "coinbase", market_type: "spot", contract_type: null, linear: false, spot: true,
      config_symbol: "SOL/USD", native_symbol: "SOL-USD", instrument_id: "instrument:v1:COINBASE:spot:SOL:USD:USD:spot", label: "Coinbase" },
  } as unknown as ScreenerRow;
  render(<table><tbody><RowDetail row={row} span={4} /></tbody></table>);
  const chart = screen.getByRole("link", { name: "Open Chart" }).getAttribute("href")!;
  const analysis = screen.getByRole("link", { name: "Analysis" }).getAttribute("href")!;
  const chartSymbol = new URLSearchParams(chart.slice(chart.indexOf("?"))).get("symbol");
  const parsed = parseAnalysisLink(analysis.slice(analysis.indexOf("?")))!;
  assert.equal(parsed.symbol, chartSymbol);
  assert.equal(parsed.from, "screener");
});
