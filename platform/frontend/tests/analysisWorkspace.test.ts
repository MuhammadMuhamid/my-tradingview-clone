/** R23 §4: analysis workspace links and per-market section selection (pure). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { analysisHref, analysisSections, marketKind, parseAnalysisLink, recordedOrigin, returnTarget } from "../lib/analysis/workspace";

test("sections per market type", () => {
  assert.deepEqual(analysisSections("instrument:v1:COINBASE:spot:BTC:USD:USD:spot"), ["technicals", "seasonality", "asset", "derivatives"]);
  assert.deepEqual(analysisSections("SOLUSDT"), ["technicals", "seasonality", "asset", "derivatives"], "a bare ticker is a Binance spot pair");
  assert.deepEqual(analysisSections("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual"), ["technicals", "seasonality", "derivatives"]);
  assert.deepEqual(analysisSections("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), ["technicals", "seasonality", "filings"]);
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

/* ── R24 B: the instrument view switcher's catalogue ── */
import { instrumentView, instrumentViews, viewForSection } from "../lib/analysis/workspace";

const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const PERP = "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";

test("every listing gets every view, in menu order and groups — available or with its specific reason", () => {
  for (const s of [SOL, AAPL, PERP, EURUSD, "instrument:v1:ARCA:etf:SPY:USD:USD:cash"]) {
    const views = instrumentViews(s);
    assert.deepEqual(views.map((v) => v.id),
      ["chart", "fundamentals", "network", "derivatives", "social", "technicals", "seasonality", "news", "community"], s);
    assert.deepEqual(views.map((v) => v.group),
      ["chart", "fundamentals", "fundamentals", "fundamentals", "fundamentals", "analysis", "analysis", "analysis", "analysis"]);
    for (const v of views) {
      // Exactly one of: an available view (section, or the chart itself) / a reason with its detail.
      assert.equal(v.reason === null, v.section !== null || v.id === "chart", `${s} ${v.id}`);
      if (v.reason) assert.ok(v.detail && v.detail.length > v.reason.length, `${s} ${v.id} explains itself`);
    }
    // Every available section of the /analysis page is reachable from the switcher, and nothing else is.
    assert.deepEqual(views.filter((v) => v.section).map((v) => v.section).sort(), [...analysisSections(s)].sort(), s);
  }
});

test("fundamentals is Asset facts for a crypto asset, Financials for a company; derivatives only where wired", () => {
  assert.equal(instrumentView(SOL, "fundamentals").label, "Asset facts");
  assert.equal(instrumentView(SOL, "fundamentals").section, "asset");
  assert.equal(instrumentView(AAPL, "fundamentals").label, "Financials");
  assert.equal(instrumentView(AAPL, "fundamentals").section, "filings");
  assert.match(instrumentView(PERP, "fundamentals").reason ?? "", /spot listing/);
  assert.match(instrumentView(EURUSD, "fundamentals").reason ?? "", /currency pairs/);
  assert.equal(instrumentView(SOL, "derivatives").section, "derivatives");
  assert.match(instrumentView(AAPL, "derivatives").reason ?? "", /options\/futures/);
  assert.equal(instrumentView(AAPL, "derivatives").ownerDecision, true);
  // Missing providers are owner decisions, and say so; a crypto-only view says why for a stock.
  assert.match(instrumentView(SOL, "network").reason ?? "", /on-chain data provider/);
  assert.equal(instrumentView(SOL, "network").ownerDecision, true);
  assert.match(instrumentView(AAPL, "network").reason ?? "", /crypto only/);
  for (const id of ["social", "news", "community"] as const) assert.ok(instrumentView(SOL, id).reason, id);
  assert.equal(viewForSection("asset"), "fundamentals");
  assert.equal(viewForSection("filings"), "fundamentals");
  assert.equal(viewForSection("technicals"), "technicals");
});
