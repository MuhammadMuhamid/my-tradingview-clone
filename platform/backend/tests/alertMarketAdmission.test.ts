/**
 * OWNER17 AL-01: which markets the notification alert engine evaluates, and
 * the words it refuses the rest in.
 *
 * Before AL-01 every non-Binance id was refused with "this alert runner
 * supports Binance Spot only" (the chart's toast: "server evaluator supports
 * Binance Spot last-price bars only"). These tests fail on that code: a
 * Coinbase, Kraken, Alpaca or OANDA id is now classified onto the shared
 * market layer under its exact id, and only genuinely unsupported inputs are
 * refused — each in a sentence.
 *
 * No network: the registry holds fixture adapters.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admitCanonicalAlert, alertMarketLabel, canonicalAlertId, classifyAlertMarket, historyNeed,
  type CanonicalAlertCheck,
} from "../src/alerts/alertMarket";
import { maxBarLagMs, newestBarVerdict, pollEveryMs } from "../src/alerts/alertFeeds";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS,
  type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { createAlpacaUsEquityAdapter, type NormalizedAlpacaAsset } from "../src/market/alpacaEquitiesAdapter";
import { ProviderRegistry } from "../src/market/registry";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";
import fs from "node:fs";
import path from "node:path";

const id = (venue: string) => `instrument:v1:${venue}:spot:BTC:USD:USD:spot`;
const COINBASE = id("COINBASE");
const KRAKEN = id("KRAKEN");
const BINANCE = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";

const spotDeps: OfficialSpotDependencies = {
  list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 1e-8 }],
  candles: async () => [],
  tickers: async () => [],
};

const alpacaFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "alpacaUsEquities.json"), "utf8")) as {
  assets: NormalizedAlpacaAsset[];
};

function registry(): ProviderRegistry {
  const value = new ProviderRegistry();
  for (const venue of ["coinbase-spot", "kraken-spot"]) {
    value.register(createOfficialSpotAdapter(OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === venue)!, spotDeps));
  }
  value.register(createAlpacaUsEquityAdapter({
    list: async () => alpacaFixture.assets, bars: async () => [], tickers: async () => [], calendar: async () => [],
    corporateActions: async () => [],
  }, { id: "alpaca-us-equities-fixture", access: { mode: "public", proof: "official_contract" } }));
  return value;
}

const check = (over: Partial<CanonicalAlertCheck> = {}): CanonicalAlertCheck => ({
  timeframe: "1h", frequency: "once_per_bar_close", conditionKind: "price",
  columns: { targetPrice: 100 }, gateTimeframes: [], ...over,
});

test("classification: Binance Spot keeps its ticker; other spot, stocks and OANDA keep their exact id", () => {
  assert.deepEqual(classifyAlertMarket("BTCUSDT"), {
    path: "binance", symbol: "BTCUSDT", canonicalInstrumentId: BINANCE, priceBasis: "last",
  });
  const binance = classifyAlertMarket(BINANCE);
  assert.ok("path" in binance && binance.path === "binance" && binance.symbol === "BTCUSDT");

  for (const [raw, basis] of [[COINBASE, "last"], [KRAKEN, "last"], [AAPL, "last"], [EURUSD, "mid"], [XAU, "mid"]] as const) {
    const market = classifyAlertMarket(raw);
    assert.ok("path" in market, `${raw} is armable`);
    assert.equal(market.path, "canonical");
    assert.equal(market.canonicalInstrumentId, raw, "the exact id, never a substitute");
    assert.equal(market.symbol, raw.toUpperCase());
    assert.equal(market.priceBasis, basis);
    // The stored (upper-cased) symbol reads back as the same exact id.
    assert.equal(canonicalAlertId(market.symbol), raw);
  }
  // Coinbase and Kraken BTC/USD are two markets, not one.
  assert.notEqual(canonicalAlertId(COINBASE.toUpperCase()), canonicalAlertId(KRAKEN.toUpperCase()));
  assert.equal(canonicalAlertId("BTCUSDT"), null);
  assert.equal(alertMarketLabel("BTCUSDT"), "BTCUSDT");
  assert.match(alertMarketLabel(COINBASE.toUpperCase()), /Coinbase/);
});

test("classification refuses perpetuals, futures, indices and non-OANDA commodities in words", () => {
  const cases: Array<[string, RegExp]> = [
    ["instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual", /perpetual futures contract/],
    ["instrument:v1:CME:future:ES:USD:USD:dated-20271217", /dated futures contract/],
    ["instrument:v1:CBOE:index:SPX:USD:USD:cash", /an index/],
    ["instrument:v1:COMEX:commodity:GC:USD:USD:cash", /only OANDA metals/],
  ];
  for (const [raw, words] of cases) {
    const result = classifyAlertMarket(raw);
    assert.ok("error" in result, raw);
    assert.equal(result.status, 422);
    assert.match(result.error, /^Alerts run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals;/);
    assert.match(result.error, words);
    assert.doesNotMatch(result.error, /Binance Spot only/);
  }
  const junk = classifyAlertMarket("not a symbol!");
  assert.ok("error" in junk && junk.status === 400);
});

test("admission: Coinbase and Kraken bar-close price and MA alerts are admitted with their own provider", async () => {
  const reg = registry();
  const coinbase = await admitCanonicalAlert(reg, COINBASE, check());
  assert.ok(coinbase.ok, JSON.stringify(coinbase));
  assert.equal(coinbase.providerId, "coinbase-spot");
  const kraken = await admitCanonicalAlert(reg, KRAKEN, check({
    conditionKind: "ma", columns: { maLength: 200 }, frequency: "once_only",
  }));
  assert.ok(kraken.ok, JSON.stringify(kraken));
  assert.equal(kraken.providerId, "kraken-spot");
  assert.equal(kraken.market.canonicalId, KRAKEN);
});

test("admission refuses intrabar cadences and candlestick patterns off Binance", async () => {
  const reg = registry();
  for (const frequency of ["once_per_bar", "once_per_minute"] as const) {
    const result = await admitCanonicalAlert(reg, COINBASE, check({ frequency }));
    assert.ok(!result.ok);
    assert.equal(result.status, 422);
    assert.match(result.error, /evaluated when each bar closes/);
    assert.match(result.error, /Choose Once per bar close or Once only/);
  }
  const pattern = await admitCanonicalAlert(reg, KRAKEN, check({ conditionKind: "candlestick_pattern" }));
  assert.ok(!pattern.ok);
  assert.match(pattern.error, /Candlestick pattern alerts run on Binance Spot only/);
});

test("admission: Kraken's 720-bar window refuses a warm-up it cannot hold, per timeframe", async () => {
  const reg = registry();
  // 720 bars include the one still forming: 719 closed bars, so an MA 720 could never have a value.
  const tooLong = await admitCanonicalAlert(reg, KRAKEN, check({ conditionKind: "ma", columns: { maLength: 720 } }));
  assert.ok(!tooLong.ok);
  assert.match(tooLong.error, /keeps only its most recent 720 1h bars \(719 closed 1h bars\)/);
  assert.match(tooLong.error, /needs 720 to warm up/);
  assert.ok((await admitCanonicalAlert(reg, KRAKEN, check({ conditionKind: "ma", columns: { maLength: 719 } }))).ok);
  // 2h is folded from Kraken's 1h: 360 2h bars, 359 closed.
  const folded = await admitCanonicalAlert(reg, KRAKEN, check({ timeframe: "2h", conditionKind: "ma", columns: { maLength: 360 } }));
  assert.ok(!folded.ok);
  assert.match(folded.error, /359 closed 2h bars/);
  // Coinbase pages back; the same length is fine there.
  assert.ok((await admitCanonicalAlert(reg, COINBASE, check({ conditionKind: "ma", columns: { maLength: 721 } }))).ok);
  // Stacked lengths count: RSI 500 + its MA 300 = 800 > 720.
  const stacked = await admitCanonicalAlert(reg, KRAKEN, check({
    conditionKind: "rsi", columns: { rsiLength: 500, rsiMaLength: 300 },
  }));
  assert.ok(!stacked.ok);
  assert.equal(historyNeed({ rsiLength: 500, rsiMaLength: 300, maLength: 10 }), 800);
});

test("admission: an unbuildable timeframe, gate or pivot period is refused, not substituted", async () => {
  const reg = registry();
  const gate = await admitCanonicalAlert(reg, COINBASE, check({ gateTimeframes: ["4h"] }));
  // Coinbase has no 4h candles; the shared layer folds 4h from its 1h, exactly as the chart does.
  assert.ok(gate.ok, JSON.stringify(gate));
  const second = await admitCanonicalAlert(reg, COINBASE, check({ timeframe: "1s" }));
  assert.ok(!second.ok);
  assert.match(second.error, /does not publish bars that build 1s bars exactly/);
  const pivot = await admitCanonicalAlert(reg, COINBASE, check({ columns: { pivotAnchor: "fortnight" } }));
  assert.ok(!pivot.ok);
  assert.match(pivot.error, /not a pivot period/);
  const unknown = await admitCanonicalAlert(reg, id("NOSUCHVENUE"), check());
  assert.ok(!unknown.ok);
  assert.doesNotMatch(unknown.error, /^Backtests run/);
});

test("admission: Alpaca IEX bars arrive 15 minutes late, so stock alerts run on 1h or longer", async () => {
  const reg = registry();
  const short = await admitCanonicalAlert(reg, AAPL, check({ timeframe: "15m" }));
  assert.ok(!short.ok, JSON.stringify(short));
  assert.match(short.error, /run on 1h bars or longer/);
  assert.match(short.error, /15 minutes after they close/);
  const hourly = await admitCanonicalAlert(reg, AAPL, check({ timeframe: "1h" }));
  assert.ok(hourly.ok, JSON.stringify(hourly));
});

// ── freshness ────────────────────────────────────────────────────────────────

const H = INTERVAL_MS["1h"];
const T = Date.UTC(2026, 11, 17, 12, 0, 0);
function bar(openTime: number, interval: Interval = "1h"): Candle {
  return { symbol: "X", interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: 1, high: 1, low: 1, close: 1, volume: 1 };
}

test("maxBarLagMs: the provider's delay, two polls and a minute", () => {
  assert.equal(pollEveryMs("1m"), 10_000);
  assert.equal(pollEveryMs("1h"), 120_000);
  assert.equal(maxBarLagMs("1h", 0), 2 * 120_000 + 60_000);
  assert.equal(maxBarLagMs("1h", 900_000), 900_000 + 2 * 120_000 + 60_000);
});

test("newestBarVerdict: fresh just after close, stale after an outage, seen once evaluated, none when empty", () => {
  const last = bar(T - H); // closed at T
  assert.equal(newestBarVerdict([], null, T, "1h", 0), "none");
  assert.equal(newestBarVerdict([last], null, T + 10_000, "1h", 0), "fresh");
  assert.equal(newestBarVerdict([last], null, T + maxBarLagMs("1h", 0), "1h", 0), "fresh");
  assert.equal(newestBarVerdict([last], null, T + maxBarLagMs("1h", 0) + 1, "1h", 0), "stale");
  // A restart three hours later: the newest bar is old, so it is not acted on.
  assert.equal(newestBarVerdict([last], null, T + 3 * H, "1h", 0), "stale");
  // Alpaca's embargo widens the window by exactly the publication delay.
  assert.equal(newestBarVerdict([last], null, T + 900_000 + 30_000, "1h", 900_000), "fresh");
  assert.equal(newestBarVerdict([last], last.openTime, T + 1_000, "1h", 0), "seen");
  assert.equal(newestBarVerdict([last], last.openTime + H, T + 1_000, "1h", 0), "seen");
});
