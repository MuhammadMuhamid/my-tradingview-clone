/** R23 §4: analysis workspace links and per-market section selection (pure). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { analysisHref, analysisSections, marketKind, parseAnalysisLink, returnTarget } from "../lib/analysis/workspace";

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
