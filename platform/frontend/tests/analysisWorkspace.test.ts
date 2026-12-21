/** R23 §4: analysis workspace links and per-market section selection (pure). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { analysisHref, analysisSections, marketKind, parseAnalysisLink, recordedOrigin, returnTarget } from "../lib/analysis/workspace";

test("sections per market type", () => {
  // R25: on-chain sections follow the free sources' coverage (BTC/ETH: network + ownership; SOL: network only).
  assert.deepEqual(analysisSections("instrument:v1:COINBASE:spot:BTC:USD:USD:spot"), ["technicals", "seasonality", "asset", "network", "ownership", "news", "social", "derivatives"]);
  assert.deepEqual(analysisSections("instrument:v1:KRAKEN:spot:XBT:USD:USD:spot"), ["technicals", "seasonality", "asset", "network", "ownership", "news", "social", "derivatives"]);
  assert.deepEqual(analysisSections("SOLUSDT"), ["technicals", "seasonality", "asset", "network", "news", "social", "derivatives"], "a bare ticker is a Binance spot pair");
  assert.deepEqual(analysisSections("instrument:v1:COINBASE:spot:DOGE:USD:USD:spot"), ["technicals", "seasonality", "asset", "derivatives"]);
  // Only where the server answers: OKX/Gate are verified venues; KuCoin is not; Kraken's Bitcoin is XBT.
  assert.ok(analysisSections("instrument:v1:OKX:spot:BTC:USDT:USDT:spot").includes("network"));
  assert.ok(!analysisSections("instrument:v1:KUCOIN:spot:BTC:USDT:USDT:spot").includes("network"));
  assert.ok(!analysisSections("instrument:v1:KRAKEN:spot:BTC:USD:USD:spot").includes("network"));
  assert.deepEqual(analysisSections("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual"), ["technicals", "seasonality", "derivatives"]);
  assert.deepEqual(analysisSections("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), ["technicals", "seasonality", "filings", "news"]);
  for (const id of ["instrument:v1:ARCA:etf:SPY:USD:USD:cash", "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash",
    "instrument:v1:OANDA:commodity:XAU:USD:USD:cash"]) {
    assert.deepEqual(analysisSections(id), ["technicals", "seasonality"], id);
  }
  assert.equal(marketKind("instrument:v1:CME:future:ES:USD:USD:dated-20270319"), "traditional_future");
});

test("links round-trip; anything malformed is dropped, not guessed", () => {
  const href = analysisHref("instrument:v1:COINBASE:spot:BTC:USD:USD:spot", "chart", "4h");
  assert.deepEqual(parseAnalysisLink(href.slice(href.indexOf("?"))),
    { symbol: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot", from: "chart", timeframe: "4h", section: null });
  assert.equal(analysisHref("SOLUSDT", "screener", "nonsense"), "/analysis?symbol=SOLUSDT&from=screener");
  assert.deepEqual(parseAnalysisLink("?symbol=solusdt&from=elsewhere&tf=9x&section=orders"),
    { symbol: "SOLUSDT", from: null, timeframe: null, section: null });
  assert.equal(parseAnalysisLink("?symbol=../../etc"), null);
  assert.equal(parseAnalysisLink(""), null);
  assert.deepEqual(returnTarget("screener"), { href: "/screener", label: "Screener" });
  assert.deepEqual(returnTarget("watchlist"), { href: "/chart", label: "Chart" });
  assert.deepEqual(returnTarget(null), { href: "/chart", label: "Chart" });
});

test("a recorded origin is used only for the same origin, its own page, and while fresh", () => {
  const store = new Map<string, string>();
  (globalThis as { sessionStorage?: unknown }).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  const put = (v: unknown) => store.set("ts.analysis.origin.v1", JSON.stringify(v));
  put({ from: "screener", path: "/screener?view=mine", at: 1_000 });
  assert.equal(recordedOrigin("screener", 2_000), "/screener?view=mine");
  assert.equal(recordedOrigin("chart", 2_000), null, "another origin");
  assert.equal(recordedOrigin("screener", 1_000 + 31 * 60_000), null, "stale");
  put({ from: "chart", path: "//evil.example/chart", at: 1_000 });
  assert.equal(recordedOrigin("chart", 2_000), null, "never an off-site path");
  put({ from: "chart", path: "/alerts", at: 1_000 });
  assert.equal(recordedOrigin("chart", 2_000), null, "not the origin's page");
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  assert.equal(recordedOrigin("chart", 2_000), null, "no storage");
});

/* ── R25: the instrument-analysis category registry ── */
import { ANALYSIS_CATEGORIES, instrumentView, instrumentViews, offeredViews, viewForSection } from "../lib/analysis/workspace";
import { chartChrome } from "../lib/analysis/chartChrome";

const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const PERP = "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const SPY = "instrument:v1:ARCA:etf:SPY:USD:USD:cash";
const ALL_IDS = ["chart", "fundamentals", "network", "derivatives", "ownership", "social", "technicals", "seasonality", "news", "community"];

test("the registry declares every category, in order and groups, for every market — available or with its specific reason", () => {
  assert.deepEqual(ANALYSIS_CATEGORIES.map((c) => c.id), ALL_IDS);
  for (const s of [SOL, AAPL, PERP, EURUSD, SPY, "BTCUSDT"]) {
    const views = instrumentViews(s);
    assert.deepEqual(views.map((v) => v.id), ALL_IDS, s);
    assert.deepEqual(views.map((v) => v.group),
      ["chart", "fundamentals", "fundamentals", "fundamentals", "fundamentals", "fundamentals", "analysis", "analysis", "analysis", "analysis"]);
    for (const v of views) {
      assert.equal(v.available, v.reason === null, `${s} ${v.id}`);
      assert.equal(v.available, v.section !== null || v.id === "chart", `${s} ${v.id}: available ⇔ it renders a section`);
      if (!v.available) assert.ok(v.detail && v.detail.length > v.reason!.length, `${s} ${v.id} explains itself`);
    }
    // Every section the /analysis page has is reachable, and nothing else is.
    assert.deepEqual(offeredViews(s).filter((v) => v.section).map((v) => v.section).sort(), [...analysisSections(s)].sort(), s);
  }
});

test("only genuinely available categories are offered — what each market has today", () => {
  const offered = (s: string) => offeredViews(s).map((v) => v.id);
  assert.deepEqual(offered(SOL), ["chart", "fundamentals", "network", "derivatives", "social", "technicals", "seasonality", "news"]);
  assert.deepEqual(offered("BTCUSDT"), ["chart", "fundamentals", "network", "derivatives", "ownership", "social", "technicals", "seasonality", "news"]);
  assert.deepEqual(offered(AAPL), ["chart", "fundamentals", "technicals", "seasonality", "news"]);
  assert.deepEqual(offered(PERP), ["chart", "derivatives", "technicals", "seasonality"]);
  assert.deepEqual(offered(SPY), ["chart", "technicals", "seasonality"]);
  assert.deepEqual(offered(EURUSD), ["chart", "technicals", "seasonality"]);
});

test("Financials is the label for every market's fundamentals; reasons name the missing provider or the market", () => {
  assert.equal(instrumentView(SOL, "fundamentals").label, "Financials");
  assert.equal(instrumentView(SOL, "fundamentals").section, "asset");
  assert.equal(instrumentView(AAPL, "fundamentals").label, "Financials");
  assert.equal(instrumentView(AAPL, "fundamentals").section, "filings");
  assert.match(instrumentView(PERP, "fundamentals").reason ?? "", /spot listing/);
  assert.match(instrumentView(EURUSD, "fundamentals").reason ?? "", /currency pairs/);
  assert.equal(instrumentView(SOL, "derivatives").section, "derivatives");
  assert.match(instrumentView(AAPL, "derivatives").reason ?? "", /options\/futures/);
  assert.equal(instrumentView(AAPL, "derivatives").ownerDecision, true);
  assert.equal(instrumentView(SOL, "network").section, "network");
  assert.equal(instrumentView("BTCUSDT", "ownership").section, "ownership");
  const DOGE = "instrument:v1:COINBASE:spot:DOGE:USD:USD:spot";
  assert.match(instrumentView(DOGE, "network").reason ?? "", /free source/);
  assert.equal(instrumentView(DOGE, "network").ownerDecision, true);
  assert.match(instrumentView(PERP, "network").reason ?? "", /spot listing/);
  assert.match(instrumentView(AAPL, "network").reason ?? "", /crypto only/);
  for (const id of ["ownership", "community"] as const) assert.ok(instrumentView(SOL, id).reason, id);
  assert.equal(instrumentView(SOL, "social").section, "social");
  assert.equal(instrumentView(AAPL, "news").section, "news");
  assert.match(instrumentView(EURUSD, "news").reason ?? "", /No news source/);
  assert.ok(instrumentView(AAPL, "social").reason);
  assert.equal(viewForSection("asset"), "fundamentals");
  assert.equal(viewForSection("filings"), "fundamentals");
  assert.equal(viewForSection("technicals"), "technicals");
});

test("chart chrome: one decision — every chart-only control hidden in any analysis view, all of it back on the chart", () => {
  assert.deepEqual(chartChrome("chart"),
    { analysis: false, toolbar: "chart", drawingRail: true, dateRangeBar: true, bottomDock: true, chartShortcuts: true, phoneChartNav: true, railPanels: "all" });
  assert.deepEqual(chartChrome(undefined), chartChrome("chart"));
  for (const id of ALL_IDS.filter((v) => v !== "chart") as Parameters<typeof chartChrome>[0][]) {
    assert.deepEqual(chartChrome(id),
      { analysis: true, toolbar: "instrument", drawingRail: false, dateRangeBar: false, bottomDock: false, chartShortcuts: false, phoneChartNav: false,
        railPanels: ["watchlist", "technicals"] }, String(id));
  }
});

test("review G1-2: a crypto listing the server does NOT verify gets no Financials/Derivatives entry — they move to Not covered", () => {
  const OKX = "instrument:v1:OKX:spot:BTC:USDT:USDT:spot";
  const offered = (ctx: { cryptoVerified: boolean | null }) => offeredViews(OKX, ctx).map((v) => v.id);
  assert.deepEqual(offered({ cryptoVerified: false }), ["chart", "technicals", "seasonality"]);
  for (const id of ["fundamentals", "derivatives"] as const) assert.ok(offered({ cryptoVerified: true }).includes(id), id);
  assert.deepEqual(offered({ cryptoVerified: null }), offered({ cryptoVerified: true }), "unknown: the market type decides");
  const fin = instrumentView(OKX, "fundamentals", { cryptoVerified: false });
  assert.equal(fin.available, false);
  assert.match(fin.detail ?? "", /never matched by ticker/);
  assert.doesNotMatch(fin.detail ?? "", /TS_UNDERLYING|_V1/, "no internal ids in user copy");
  // A contract keeps its own venue figures whatever the spot identity says.
  assert.equal(instrumentView(PERP, "derivatives", { cryptoVerified: false }).available, true);
});
