/**
 * RESBT-01: the Backtest/Optimize market field's words — refusal before a
 * run, the fee note, and the result page's data source and fee basis.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { amountCurrency, chargedFee, marketLabel, marketNote, marketRefusal, marketVenue, venueFee } from "../lib/researchMarkets";
import { drawdownText, pineMarketNotes, runFailure, runSettings, runSymbolLabel } from "../lib/backtestFigures";
import { researchAssumptions } from "../lib/workstation";
import type { Backtest } from "../lib/types";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const fees = { fees: {
  COINBASE: { venueId: "COINBASE", takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/", checked: "2026-12-15" },
  BINANCE: { venueId: "BINANCE", takerPct: 0.1, basis: "Binance Spot regular-user taker", source: "https://www.binance.com/", checked: "2026-12-15" },
} };

test("crypto spot, U.S. stocks/ETFs and OANDA FX may be backtested; anything else is said before a run", () => {
  assert.equal(marketRefusal(COINBASE), null);
  assert.equal(marketRefusal("SOLUSDT"), null);
  // RESBT-02: stocks, ETFs and FX run now.
  assert.equal(marketRefusal("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), null);
  assert.equal(marketRefusal("instrument:v1:ARCA:etf:SPY:USD:USD:cash"), null);
  assert.equal(marketRefusal("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash"), null);
  assert.match(marketRefusal("instrument:v1:BYBIT:perpetual:BTC:USDT:USDT:perpetual")!,
    /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a perpetual futures contract\.$/);
  assert.match(marketRefusal("instrument:v1:CME:future:ES:USD:USD:dated-20270319")!, /is a dated futures contract\.$/);
});

test("a stock or FX market says in one line what differs, including no margin", () => {
  assert.equal(marketNote(COINBASE), null);
  assert.match(marketNote("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash")!, /Regular hours only.*no commission.*no margin/);
  const fx = marketNote("instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash")!;
  assert.match(fx, /each buy pays the ask and each sell the bid/);
  assert.match(fx, /Amounts are in JPY/);
  assert.match(fx, /No margin, leverage or overnight financing/);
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

test("an FX result names its hours, spread, currency, units and that no margin was used", () => {
  const bt = {
    id: "b", strategyId: 1, symbol: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", timeframe: "1h", status: "done",
    startTime: "2026-01-05T00:00:00Z", endTime: "2026-01-30T00:00:00Z", params: { qty_cash: 500 }, initialCapital: 1000,
    commissionPct: 0, slippageTicks: 0, createdAt: "2026-02-01T00:00:00Z",
    resultProvenance: { accountCurrency: "USD", sessionMode: "oanda_fx_week",
      sizing: { note: "Whole units of the base currency, as OANDA trades." },
      dataSource: { providerLabel: "OANDA FX · practice", providerSymbol: "EUR_USD", feed: "OANDA public candles",
        feeds: [{ closedDays: [{ reason: "No 1h bar for 24 hours of the trading week: taken as a day OANDA did not trade (a holiday)." }] }] },
      costs: { tickSize: 0.0001, spread: { paid: 1.234, note: "Bars are OANDA mid prices." },
        fee: { venueId: "OANDA", basis: "venue_default_taker", venueDefault: { takerPct: 0, basis: "OANDA standard account", source: "https://www.oanda.com/" } } } },
  } as unknown as Backtest;
  const rows = new Map(runSettings(bt, []).map((r) => [r.label, r]));
  assert.match(rows.get("Market hours")?.value ?? "", /OANDA's FX week .* 1 closed day$/);
  assert.match(rows.get("Market hours")?.title ?? "", /did not trade/);
  assert.equal(rows.get("Spread")?.value, "1.23 USD paid (half the bid/ask on each fill)");
  assert.equal(rows.get("Currency")?.value, "All amounts in USD");
  assert.match(rows.get("Units")?.value ?? "", /Whole units/);
  assert.equal(rows.get("Margin")?.value, "None — cash account, long only, no leverage");
  assert.equal(runFailure("OANDA OTC FX EUR_USD 1h: there is no bar from 2026-01-14T15:00 UTC to 2026-01-14T16:00 UTC, and the market was open then (…).").action,
    "Change the market, timeframe or dates as the sentence says, then run again.");
});

test("a run page names its market as a ticker and venue, and a zero drawdown is not negative", () => {
  assert.equal(runSymbolLabel(COINBASE), "BTCUSD · Coinbase");
  assert.equal(runSymbolLabel("BTCUSDT"), "BTCUSDT");
  assert.equal(drawdownText(0), "0.00%");
  assert.equal(drawdownText(0.001), "0.00%");
  assert.equal(drawdownText(12.345), "-12.35%");
});

test("review L2/M2: a yen-quoted run states JPY on its capital and order size; a stock run counts its no-trade bars", () => {
  assert.equal(amountCurrency("instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash"), "JPY");
  assert.equal(amountCurrency("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash"), null);
  assert.equal(amountCurrency("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), null);
  assert.equal(amountCurrency(COINBASE), null);
  assert.equal(amountCurrency("BTCUSDT"), null);
  const yen = {
    id: "b", strategyId: 1, symbol: "instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash", timeframe: "1h", status: "done",
    startTime: "2026-01-05T00:00:00Z", endTime: "2026-01-30T00:00:00Z", params: { qty_cash: 930 }, initialCapital: 150000,
    commissionPct: 0, slippageTicks: 0, createdAt: "2026-02-01T00:00:00Z",
    executionTruth: { sizing: { mode: "fixed_cash", value: 930 } },
    resultProvenance: { accountCurrency: "JPY", sessionMode: "oanda_fx_week" },
  } as unknown as Backtest;
  const y = new Map(runSettings(yen, []).map((r) => [r.label, r]));
  assert.equal(y.get("Initial capital")?.value, `${(150000).toLocaleString()} JPY`);
  assert.equal(y.get("Position size")?.value, "930 JPY cash per entry");
  const stock = {
    ...yen, symbol: "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", initialCapital: 1000,
    resultProvenance: { accountCurrency: "USD", sessionMode: "us_equity_regular", adjustmentMode: "split",
      dataSource: { providerLabel: "Alpaca U.S. Equities", providerSymbol: "AAPL",
        feeds: [{ noTradeBars: { count: 3, note: "3 1m bars missing while the market was open … taken as no trade." } }, {}] } },
  } as unknown as Backtest;
  const s = new Map(runSettings(stock, []).map((r) => [r.label, r]));
  assert.equal(s.get("Initial capital")?.value, (1000).toLocaleString(), "dollars carry no suffix");
  assert.equal(s.get("Market hours")?.value, "Regular session only; split-adjusted prices · 3 bars with no trade");
  assert.match(s.get("Market hours")?.title ?? "", /taken as no trade/);
});

test("recheck: a Pine strategy result names a shortened warm-up, bars with no trade and closed days in the result page's words", () => {
  assert.deepEqual(pineMarketNotes(undefined), []);
  assert.deepEqual(pineMarketNotes({ prices: "venue trades" }), []);
  assert.deepEqual(pineMarketNotes({
    warmupShortened: { reason: "Alpaca U.S. Equities has only 813 1h bars of AAPL before this run's start" },
    noTradeBars: { count: 2, note: "2 15m bars missing while the market was open" },
    closedDays: [{ reason: "No 1h bar for 24 hours … a holiday." }],
  }), [
    { label: "Warm-up", value: "warm-up shortened", title: "Alpaca U.S. Equities has only 813 1h bars of AAPL before this run's start" },
    { label: "No trade", value: "2 bars with no trade", title: "2 15m bars missing while the market was open" },
    { label: "Closed days", value: "1 closed day", title: "No 1h bar for 24 hours … a holiday." },
  ]);
});

test("RESBT-03: OANDA gold is runnable with its metals hours stated; a commodity elsewhere is refused in a sentence", () => {
  const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";
  assert.equal(marketRefusal(XAU), null);
  assert.match(marketNote(XAU) ?? "", /OANDA's metals hours \(Sun 18:00 – Fri 17:00 New York, closed 17:00–18:00 daily\).*Amounts are in USD/);
  assert.match(marketRefusal("instrument:v1:KRAKEN:commodity:XAU:USD:USD:cash") ?? "",
    /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a commodity, and only OANDA metals come with the trading hours a backtest needs here\.$/);
  const bt = {
    id: "g", strategyId: 1, symbol: XAU, timeframe: "1h", status: "done",
    startTime: "2026-01-05T00:00:00Z", endTime: "2026-01-30T00:00:00Z", params: { qty_cash: 10000 }, initialCapital: 100000,
    commissionPct: 0, slippageTicks: 0, createdAt: "2026-02-01T00:00:00Z",
    resultProvenance: { accountCurrency: "USD", sessionMode: "oanda_metals_week", sizing: { note: "Whole units of XAU" } },
  } as unknown as Backtest;
  const rows = new Map(runSettings(bt, []).map((r) => [r.label, r]));
  assert.equal(rows.get("Market hours")?.value, "OANDA's metals week (Sun 18:00 – Fri 17:00 New York, closed 17:00–18:00 daily)");
  assert.equal(rows.get("Currency")?.value, "All amounts in USD");
  assert.equal(rows.get("Margin")?.value, "None — cash account, long only, no leverage");
});
