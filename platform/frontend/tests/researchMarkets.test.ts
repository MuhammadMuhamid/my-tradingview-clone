/**
 * RESBT-01: the Backtest/Optimize market field's words — refusal before a
 * run, the fee note, and the result page's data source and fee basis.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chargedFee, marketLabel, marketRefusal, marketVenue, venueFee } from "../lib/researchMarkets";
import { runFailure, runSettings } from "../lib/backtestFigures";
import { researchAssumptions } from "../lib/workstation";
import type { Backtest } from "../lib/types";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const fees = { fees: {
  COINBASE: { venueId: "COINBASE", takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/", checked: "2026-12-15" },
  BINANCE: { venueId: "BINANCE", takerPct: 0.1, basis: "Binance Spot regular-user taker", source: "https://www.binance.com/", checked: "2026-12-15" },
} };

test("only crypto spot markets may be backtested, said before a run", () => {
  assert.equal(marketRefusal(COINBASE), null);
  assert.equal(marketRefusal("SOLUSDT"), null);
  assert.equal(marketRefusal("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"),
    "Backtests run on crypto spot markets; AAPL · Nasdaq is a stock.");
  assert.match(marketRefusal("instrument:v1:BYBIT:perpetual:BTC:USDT:USDT:perpetual")!, /is a perpetual futures contract\.$/);
  assert.match(marketRefusal("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash")!, /is an FX pair\.$/);
});

test("the fee note says what will be charged and whose figure it is", () => {
  assert.equal(marketVenue(COINBASE), "COINBASE");
  assert.equal(marketVenue("SOLUSDT"), "BINANCE");
  assert.equal(venueFee(COINBASE, fees)?.takerPct, 0.6);
  assert.deepEqual(chargedFee(COINBASE, false, Number.NaN, fees),
    { pct: 0.6, note: "Charged: 0.6% per fill, Coinbase's default (Coinbase Exchange $0–10K tier taker)." });
  assert.deepEqual(chargedFee(COINBASE, true, 0.1, fees),
    { pct: 0.1, note: "Charged: 0.1% per fill, your figure. Coinbase's default is 0.6% (Coinbase Exchange $0–10K tier taker)." });
  assert.match(chargedFee("instrument:v1:OKX:spot:BTC:USDT:USDT:spot", false, Number.NaN, fees).note, /No default fee is on file for OKX/);
  // Review F4: before the market list answers (or if it never does), no fee is assumed — the server charges the venue's.
  assert.deepEqual(chargedFee(COINBASE, false, Number.NaN, null),
    { pct: null, note: "Charged: Coinbase's default fee, set by the server when the run is queued." });
  assert.equal(marketLabel(COINBASE), "BTCUSD · Coinbase");
});

test("a result names its venue, feed and fee basis", () => {
  const bt = {
    id: "b", strategyId: 1, configId: null, symbol: COINBASE, timeframe: "1h",
    startTime: "2026-10-01T00:00:00Z", endTime: "2026-10-10T00:00:00Z", params: { qty_cash: 100 },
    initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, holdoutFraction: null, status: "done", error: null,
    metrics: null, equityCurve: null, engineFingerprint: "corrections:v7:x", createdAt: "2026-10-10T00:00:00Z",
    resultProvenance: { engineVersion: "v2-corrected", providerId: "coinbase-spot", feedId: "coinbase-spot:public-candles",
      dataSource: { venueLabel: "Coinbase", providerLabel: "Coinbase Exchange Spot", providerSymbol: "BTC-USD",
        feed: "Coinbase Exchange Spot public candles, through the platform candle cache" },
      costs: { tickSize: 0.01, fee: { venueId: "COINBASE", basis: "venue_default_taker",
        venueDefault: { takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/" } } } },
  } as unknown as Backtest;
  const rows = new Map(runSettings(bt, []).map((r) => [r.label, r]));
  assert.equal(rows.get("Symbol")?.value, "BTCUSD · Coinbase");
  assert.equal(rows.get("Data source")?.value, "Coinbase Exchange Spot · BTC-USD");
  assert.match(rows.get("Data source")?.title ?? "", /public candles/);
  assert.equal(rows.get("Commission")?.value, "0.6% per fill (Coinbase default taker)");
  assert.match(rows.get("Commission")?.title ?? "", /help\.coinbase\.com/);
  const kraken = { ...bt, resultProvenance: { ...(bt.resultProvenance as object), dataSource: {
    providerLabel: "Kraken Spot", providerSymbol: "XBT/USD", feed: "Kraken Spot public candles",
    feeds: [{ warmupShortened: { reason: "Kraken Spot serves only its most recent 720 1h bars, so indicator warm-up is shorter." } }] } } } as Backtest;
  const k = new Map(runSettings(kraken, []).map((r) => [r.label, r]));
  assert.equal(k.get("Data source")?.value, "Kraken Spot · XBT/USD · warm-up shortened");
  assert.match(k.get("Data source")?.title ?? "", /720 1h bars/);
});

test("a canonical market's refusal is said in its own words, not as a Binance failure", () => {
  const sentence = "Kraken Spot serves only its most recent 720 1h bars (from 2026-11-15T00:00 UTC); this run starts 2026-10-01T00:00 UTC. Choose a later start date or a longer timeframe.";
  assert.equal(runFailure(sentence).headline, sentence);
  const gap = runFailure(`internal candle gap in ${COINBASE} 1m: 2 1m bar(s) missing; first gap is after …`);
  assert.match(gap.headline, /venue published no candle/);
  assert.deepEqual(researchAssumptions(COINBASE).slice(0, 2), ["Engine v2-corrected", "COINBASE public candles"]);
});
