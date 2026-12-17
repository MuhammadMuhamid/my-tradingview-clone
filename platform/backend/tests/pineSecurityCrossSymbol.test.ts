/**
 * PINEXS-01: `request.security` on ANOTHER symbol reads that symbol's own
 * bars, aligned to the chart with TradingView's historical semantics:
 * lookahead_off (a chart bar sees only the other symbol's bars that CLOSED at
 * or before it) and gaps_off (the last value is carried forward, e.g. over a
 * stock market's closed hours). Every expected value here is computed by hand
 * from deterministic candles.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PineInterpreter, securityFeedKey, type SecurityFeed } from "../src/pine/interpreter";
import { executePine } from "../src/pine/runner.worker";
import {
  loadSecurityFeeds, MAX_SECURITY_SYMBOLS, parsePineSymbol, resolveSecuritySymbol, SecuritySymbolError,
} from "../src/pine/securitySymbols";
import type { ProviderRegistry } from "../src/market/registry";
import type { Bars } from "../src/engine/mtf";
import type { Candle, Interval } from "../src/types/market";

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.UTC(2026, 0, 5); // a Monday, 00:00 UTC

/** Bars at the given open times (ms), each closing `stepMs` − 1 later, valued f(k). */
function bars(symbol: string, interval: string, stepMs: number, opens: number[], f: (k: number) => number): Bars {
  const out: Bars = { symbol, interval: interval as Bars["interval"], time: [], open: [], high: [], low: [], close: [],
    volume: [], closeTime: [], length: opens.length };
  opens.forEach((t, k) => {
    const v = f(k);
    out.time.push(t); out.open.push(v); out.high.push(v + 1); out.low.push(v - 1); out.close.push(v);
    out.volume.push(1); out.closeTime.push(t + stepMs - 1);
  });
  return out;
}
const every = (start: number, stepMs: number, n: number) => Array.from({ length: n }, (_, k) => start + k * stepMs);

const BTC15 = bars("BTCUSDT", "15m", 15 * MIN, every(T0, 15 * MIN, 32), (k) => 100 + k);
const ETH15 = bars("ETHUSDT", "15m", 15 * MIN, every(T0, 15 * MIN, 32), (k) => 2000 + 2 * k);
const ETH1H = bars("ETHUSDT", "1h", H, every(T0, H, 8), (k) => 500 + k);

function plot(source: string, chart: Bars, symbolFeeds: Record<string, SecurityFeed>, title = "v") {
  const out = new PineInterpreter(source).run({ bars: chart, startIdx: 0, endIdx: chart.length - 1, symbolFeeds });
  return out.plots.find((p) => p.title === title)!.data.map((v) => (v === null || Number.isNaN(v) ? null : v));
}
const indicator = (call: string) => `//@version=5\nindicator("x")\nplot(${call}, "v")`;

test("same timeframe, another symbol: each chart bar reads the other symbol's bar with the same time", () => {
  const values = plot(indicator('request.security("BINANCE:ETHUSDT", timeframe.period, close)'), BTC15,
    { [securityFeedKey("BINANCE:ETHUSDT", "")]: ETH15 });
  assert.deepEqual(values, ETH15.close);
});

test("the expression runs in the other symbol's context: ta.sma(close, 3) is ETH's SMA, not BTC's", () => {
  const values = plot(indicator('request.security("ETHUSDT", "", ta.sma(close, 3))'), BTC15,
    { [securityFeedKey("ETHUSDT", "")]: ETH15 });
  assert.equal(values[0], null);
  assert.equal(values[1], null);
  // ETH closes 2000, 2002, 2004 → 2002; then 2004, 2006, …
  assert.equal(values[2], 2002);
  assert.equal(values[31], (2058 + 2060 + 2062) / 3);
});

test("higher timeframe, another symbol: a 15m bar sees only ETH hours that have CLOSED (no lookahead)", () => {
  const values = plot(indicator('request.security("ETHUSDT", "60", close)'), BTC15,
    { [securityFeedKey("ETHUSDT", "60")]: ETH1H });
  values.forEach((v, i) => {
    // 15m bar i closes at T0 + (i+1)·15m − 1; the hours closed by then: floor((i+1)/4).
    const closedHours = Math.floor((i + 1) / 4);
    assert.equal(v, closedHours === 0 ? null : 500 + closedHours - 1, `bar ${i}`);
    if (v !== null) {
      const used = ETH1H.close.indexOf(v);
      assert.ok(ETH1H.closeTime[used]! <= BTC15.closeTime[i]!, `bar ${i} read an hour that had not closed`);
    }
  });
  // The first hour is visible on its 4th (last) 15m bar, exactly when it closes.
  assert.deepEqual(values.slice(0, 5), [null, null, null, 500, 500]);
});

test("a gap in the other symbol's bars is filled forward (gaps_off)", () => {
  const holed = bars("ETHUSDT", "15m", 15 * MIN, every(T0, 15 * MIN, 32).filter((_, k) => k < 10 || k > 13),
    (k) => 3000 + k);
  const values = plot(indicator('request.security("ETHUSDT", "", close, gaps=barmerge.gaps_off)'), BTC15,
    { [securityFeedKey("ETHUSDT", "")]: holed });
  // Bars 10–13 are missing: the value of bar 9 (3009) is carried; bar 14 is the 11th loaded bar (3010).
  assert.deepEqual(values.slice(8, 16), [3008, 3009, 3009, 3009, 3009, 3009, 3010, 3011]);
});

test("session mismatch: a stock's regular-session hours on a 24/7 BTC chart, carried over the closed hours", () => {
  // Two days of BTC 1h; AAPL regular-session buckets anchored 09:30 ET = 14:30 UTC (January): 14:30 … 20:30.
  const btc = bars("BTCUSDT", "1h", H, every(T0, H, 48), (k) => 100 + k);
  const opens = [0, 1].flatMap((d) => every(T0 + d * 24 * H + 14 * H + 30 * MIN, H, 7));
  // The last session bucket (20:30) is only 30 minutes long: it closes at 21:00.
  const aapl = bars("NASDAQ:AAPL", "1h", H, opens, (k) => 300 + k);
  aapl.closeTime[6] = T0 + 21 * H - 1;
  aapl.closeTime[13] = T0 + 24 * H + 21 * H - 1;
  const values = plot(indicator('request.security("NASDAQ:AAPL", "", close)'), btc,
    { [securityFeedKey("NASDAQ:AAPL", "")]: aapl });
  // BTC hour h closes at h:59:59.999. AAPL's 14:30 bucket closes 15:29:59.999, so it is first seen on BTC 15:00.
  for (let h = 0; h <= 14; h++) assert.equal(values[h], null, `day 1 ${h}:00 is before AAPL's first close`);
  assert.equal(values[15], 300); // 14:30 bucket
  assert.equal(values[19], 304); // 18:30 bucket closed at 19:29
  assert.equal(values[20], 306); // 19:30 (closed 20:29) and the short 20:30 bucket (closed 20:59) both closed
  for (let h = 21; h < 24; h++) assert.equal(values[h], 306, `day 1 ${h}:00 carries the close`);
  for (let h = 24; h <= 38; h++) assert.equal(values[h], 306, `night and day 2 morning ${h - 24}:00 carry the close`);
  assert.equal(values[39], 307); // day 2, 15:00 UTC
});

test("session mismatch, the other way: BTC on an AAPL chart reads the BTC hour that closed with each AAPL bar", () => {
  const opens = [0, 1].flatMap((d) => every(T0 + d * 24 * H + 14 * H, H, 7)); // clock-hour buckets, for clarity
  const aapl = bars("NASDAQ:AAPL", "1h", H, opens, (k) => 300 + k);
  const btc = bars("BINANCE:BTCUSDT", "1h", H, every(T0, H, 48), (k) => 100 + k);
  const values = plot(indicator('request.security("BINANCE:BTCUSDT", "", close)'), aapl,
    { [securityFeedKey("BINANCE:BTCUSDT", "")]: btc });
  assert.deepEqual(values, [114, 115, 116, 117, 118, 119, 120, 138, 139, 140, 141, 142, 143, 144]);
});

test("the chart's own symbol in any spelling needs no feed; another symbol without its feed is refused by name", () => {
  assert.deepEqual(plot(indicator('request.security("BINANCE:BTCUSDT", "", close)'), BTC15, {}), BTC15.close);
  assert.throws(() => plot(indicator('request.security("ETHUSDT", "", close)'), BTC15, {}),
    /request\.security asks for ETHUSDT, another instrument than the chart's \(BTCUSDT\), and its bars were not loaded/);
  // A feed for ANOTHER symbol is never used for this one.
  assert.throws(() => plot(indicator('request.security("SOLUSDT", "", close)'), BTC15,
    { [securityFeedKey("ETHUSDT", "")]: ETH15 }), /asks for SOLUSDT/);
  // Lower than the chart's timeframe: refused as such.
  assert.throws(() => plot(indicator('request.security("ETHUSDT", "5", close)'), BTC15, {}),
    /asks for a lower timeframe than the chart's '15m'/);
});

test("the declaration pass lists other symbols with the chart's timeframe as '' and the line", () => {
  const { meta, errors } = PineInterpreter.compile('//@version=5\nindicator("x")\n'
    + 'a = request.security("ETHUSDT", timeframe.period, close)\n'
    + 'b = request.security("COINBASE:ETHUSD", "240", close)\n'
    + 'c = request.security(syminfo.tickerid, "D", close)\nplot(a + b + c)');
  assert.deepEqual(errors, []);
  assert.deepEqual(meta.securitySymbols, [
    { symbol: "ETHUSDT", timeframe: "", line: 3 },
    { symbol: "COINBASE:ETHUSD", timeframe: "240", line: 4 },
  ]);
  assert.deepEqual(meta.securityTimeframes, ["240", "D"]);
});

test("a strategy trades on another symbol's close: entries and exits by hand", () => {
  // ETH (2000 + 2k) crosses above 2020 at k = 11 (2022) and falls back under on k = 20 → no, ETH rises;
  // use a tent: ETH = 2000 + 2k up to k = 15, then down 2 per bar.
  const eth = bars("ETHUSDT", "15m", 15 * MIN, every(T0, 15 * MIN, 32), (k) => (k <= 15 ? 2000 + 2 * k : 2030 - 2 * (k - 15)));
  const source = '//@version=5\nstrategy("x", initial_capital=10000, default_qty_type=strategy.fixed, default_qty_value=1)\n'
    + 'e = request.security("BINANCE:ETHUSDT", "", close)\n'
    + 'if ta.crossover(e, 2020)\n    strategy.entry("L", strategy.long)\n'
    + 'if ta.crossunder(e, 2020)\n    strategy.close("L")';
  const res = executePine({ source, bars: BTC15, startIdx: 0, endIdx: BTC15.length - 1, timeBudgetMs: 10_000,
    broker: { initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1000, qtyPctEquity: 0 },
    symbolFeeds: { [securityFeedKey("BINANCE:ETHUSDT", "")]: eth } });
  assert.equal(res.kind, "ok", JSON.stringify(res).slice(0, 400));
  const run = (res as unknown as { run: { trades: { entryTime: number; exitTime: number; entryPrice: number; exitPrice: number; qty: number }[] } }).run;
  assert.equal(run.trades.length, 1);
  const [trade] = run.trades;
  // Crossover on k = 11 (2022 > 2020, 2020 not > 2020 at k = 10); filled at the NEXT BTC bar's open: bar 12 = 112.
  assert.equal(trade!.entryTime, BTC15.time[12]);
  assert.equal(trade!.entryPrice, 112);
  // ETH: k = 20 → 2020, k = 21 → 2018 < 2020 crossunder on k = 21; exit at bar 22's open = 122.
  assert.equal(trade!.exitTime, BTC15.time[22]);
  assert.equal(trade!.exitPrice, 122);
  assert.equal(trade!.qty, 1);
});

// ── resolving and loading ────────────────────────────────────────────────────

test("parsePineSymbol: venue prefix and separators", () => {
  assert.deepEqual(parsePineSymbol(" binance:eth/usdt "), { venue: "BINANCE", ticker: "ETHUSDT" });
  assert.deepEqual(parsePineSymbol("AAPL"), { venue: null, ticker: "AAPL" });
  assert.deepEqual(parsePineSymbol("OANDA:EUR_USD"), { venue: "OANDA", ticker: "EURUSD" });
});

type Listed = { canonicalId: string; venueId: string; instrumentType: string; baseAsset: string; quoteAsset: string };
function fakeRegistry(listed: Listed[]): ProviderRegistry {
  const provider = { id: "fake", catalog: { availability: { support: "supported" } } };
  return {
    forVenue: (venue: string) => (listed.some((l) => l.venueId === venue.toUpperCase()) ? [provider] : []),
    catalog: async () => listed.map((identity) => ({ identity })),
  } as unknown as ProviderRegistry;
}
const ETH_USD = { canonicalId: "instrument:v1:COINBASE:spot:ETH:USD:USD:spot", venueId: "COINBASE", instrumentType: "spot",
  baseAsset: "ETH", quoteAsset: "USD" };

test("resolving: exact market on the named venue, the chart's venue by default; never another venue or type", async () => {
  const registry = fakeRegistry([ETH_USD,
    { ...ETH_USD, canonicalId: "instrument:v1:COINBASE:perpetual:ETH:USD:USD:perp", instrumentType: "perpetual" }]);
  const ctx = { chartVenue: "COINBASE" };
  const found = await resolveSecuritySymbol(registry, { symbol: "ETHUSD", timeframe: "" }, ctx);
  assert.deepEqual(found, { kind: "canonical", canonicalId: ETH_USD.canonicalId, pineSymbol: "COINBASE:ETHUSD", label: "Coinbase ETHUSD" });
  // ETHUSDT is not ETH-USD: refused, not substituted.
  await assert.rejects(resolveSecuritySymbol(registry, { symbol: "COINBASE:ETHUSDT", timeframe: "", line: 4 }, ctx),
    (err: unknown) => err instanceof SecuritySymbolError && err.line === 4
      && /not a market this platform reads on Coinbase .*does not substitute/.test(err.message));
  // Kraken lists nothing here: refused on Kraken, not read from Coinbase.
  await assert.rejects(resolveSecuritySymbol(registry, { symbol: "KRAKEN:ETHUSD", timeframe: "" }, ctx),
    /not a market this platform reads on Kraken/);
  await assert.rejects(resolveSecuritySymbol(registry, { symbol: "NOPE:ETHUSD", timeframe: "" }, ctx),
    /NOPE is not a venue this platform reads/);
});

test("resolving: two markets spelled the same are ambiguous and refused", async () => {
  const registry = fakeRegistry([ETH_USD, { ...ETH_USD, canonicalId: "instrument:v1:COINBASE:spot:ETH:USD:USD:spot2" }]);
  await assert.rejects(resolveSecuritySymbol(registry, { symbol: "ETHUSD", timeframe: "" }, { chartVenue: "COINBASE" }),
    /matches 2 markets on Coinbase .*will not choose one/);
});

function storeCtx(reads: string[], listed = ["ETHUSDT", "SOLUSDT", "BTCUSDT"]) {
  return {
    chartSymbol: "BTCUSDT", chartVenue: "BINANCE", chartInterval: "15m", fromMs: T0, startMs: T0 + 4 * H, endMs: T0 + 8 * H - 1,
    mode: "indicator" as const,
    store: {
      has: async (ticker: string) => listed.includes(ticker),
      read: async (ticker: string, interval: Interval, fromMs: number, endMs: number): Promise<Candle[]> => {
        reads.push(`${ticker} ${interval}`);
        const step = interval === "1h" ? H : 15 * MIN;
        const rows: Candle[] = [];
        for (let t = fromMs; t <= endMs; t += step) {
          rows.push({ symbol: ticker, interval, openTime: t, closeTime: t + step - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 });
        }
        return rows;
      },
    },
  };
}

test("loading on the Binance store: each market and interval read once, keyed as the script spells it", async () => {
  const reads: string[] = [];
  const feeds = await loadSecurityFeeds(fakeRegistry([]), [
    { symbol: "ETHUSDT", timeframe: "" },
    { symbol: "BINANCE:ETHUSDT", timeframe: "" },
    { symbol: "ETHUSDT", timeframe: "60" },
    { symbol: "BINANCE:BTCUSDT", timeframe: "60" }, // the chart's own: no extra feed
    { symbol: "ETHUSDT", timeframe: "5" },          // lower than the chart: not read (the run refuses it)
  ], storeCtx(reads));
  assert.deepEqual(reads, ["ETHUSDT 15m", "ETHUSDT 1h"]);
  assert.deepEqual(Object.keys(feeds).sort(), ["BINANCE:ETHUSDT|", "ETHUSDT|", "ETHUSDT|60"]);
  assert.equal(feeds["ETHUSDT|60"]!.interval, "1h");
  assert.equal(feeds["ETHUSDT|"]!.symbol, "ETHUSDT");
  // Forming bars are never handed over: the last loaded bar closes by endMs.
  assert.ok(feeds["ETHUSDT|60"]!.closeTime.at(-1)! <= T0 + 8 * H - 1);
});

test("loading: a pair missing from the store, or more than the symbol limit, is refused before anything is read", async () => {
  const reads: string[] = [];
  await assert.rejects(loadSecurityFeeds(fakeRegistry([]), [{ symbol: "DOGEUSDT", timeframe: "", line: 7 }], storeCtx(reads)),
    (err: unknown) => err instanceof SecuritySymbolError && err.line === 7
      && /DOGEUSDT, which is not a Binance Spot pair here/.test(err.message));
  const many = ["A", "B", "C", "D", "E", "F"].map((s) => ({ symbol: `${s}USDT`, timeframe: "" }));
  await assert.rejects(loadSecurityFeeds(fakeRegistry([]), many, storeCtx(reads)),
    new RegExp(`reads 6 other symbols .* at most ${MAX_SECURITY_SYMBOLS}`));
  assert.deepEqual(reads, []);
});

test("review LOW-4: another symbol's shortened warm-up is reported as a run warning at the request's line", () => {
  const note = "Coinbase ETHUSD 15m: Coinbase keeps only its most recent 300 15m bars, so this symbol's warm-up before the start is shorter than the chart's.";
  const out = new PineInterpreter(indicator('request.security("ETHUSDT", "", close)')).run({
    bars: BTC15, startIdx: 0, endIdx: BTC15.length - 1,
    symbolFeeds: { [securityFeedKey("ETHUSDT", "")]: { ...ETH15, warmupNote: note } } });
  assert.deepEqual(out.meta.warnings.filter((w) => w.message === note), [{ line: 3, message: note }]);
});
