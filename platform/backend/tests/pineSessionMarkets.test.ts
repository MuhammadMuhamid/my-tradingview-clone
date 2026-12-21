/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-02: a Pine strategy() on a U.S. stock chart (Alpaca) and an OANDA FX
 * chart, through `POST /api/pine/run` — the route that answered
 * "Strategy tests run on Binance Spot pairs" for every non-Binance chart.
 *
 * Real Alpaca and OANDA adapters over in-memory fixtures; no network, and the
 * Binance store's database is never touched.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { pineRoutesFor } from "../src/api/routes/pine";
import { forgetRememberedReads } from "../src/engine/marketSource";
import { createAlpacaUsEquityAdapter } from "../src/market/alpacaEquitiesAdapter";
import { configuredOandaPracticeAdapter } from "../src/market/oandaV20";
import { oandaFxPracticeAdapter } from "../src/market/officialTraditionalAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { equityDeps, fxHalf, fxHttp, fxMid, price } from "./support/sessionMarkets";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const WHOLE = "instrument:v1:NYSE:stock:WHL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
/** Enters every tenth bar and closes five bars later, so trades open and close on any series. */
const STRATEGY = '//@version=5\nstrategy("s")\nif bar_index % 10 == 3\n    strategy.entry("L", strategy.long)\nif bar_index % 10 == 8\n    strategy.close("L")';

async function server(t: TestContext, equities = equityDeps({ base: 100 })) {
  const queries: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => { queries.push(sql); throw new Error("reached the Binance store"); });
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(equities));
  registry.register(configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fxHttp()));
  const previous = config.authEnabled;
  config.authEnabled = true;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(registry));
  t.after(async () => { config.authEnabled = previous; await app.close(); t.mock.restoreAll(); forgetRememberedReads(); });
  return { app, queries };
}

const window = { timeframe: "1h", startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z" };
type Body = { ok: boolean; errors: { message: string }[]; trades: { entryTime: number; entryPrice: number; exitTime: number;
  exitPrice: number; qty: number }[]; market: Record<string, any> };

test("a Pine strategy runs on a stock chart: regular-session split-adjusted bars, no commission, whole shares where Alpaca says so", async (t) => {
  const { app, queries } = await server(t);
  const res = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: AAPL, ...window, qtyCash: 450 } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as Body;
  assert.equal(body.ok, true, JSON.stringify(body.errors));
  assert.ok(body.trades.length > 0);
  assert.equal(body.market.fee.appliedPct, 0);
  assert.equal(body.market.accountCurrency, "USD");
  // Review H2: split-adjusted like a native backtest, and it says so.
  // OWNER17 CH-01: the chart's adjustment is the reader's choice now, so the result names what the
  // STRATEGY read and the tester compares it with the chart (frontend `pineMarketNotes`).
  assert.match(body.market.prices, /regular session, split-adjusted: a strategy test always reads split-adjusted bars, whatever the chart draws/);
  assert.equal(body.market.adjustment, "split");
  // Every entry inside regular hours (09:30–16:00 New York = 14:30–21:00Z in January).
  for (const trade of body.trades) {
    const minutes = new Date(trade.entryTime).getUTCHours() * 60 + new Date(trade.entryTime).getUTCMinutes();
    assert.ok(minutes >= 14 * 60 + 30 && minutes < 21 * 60, new Date(trade.entryTime).toISOString());
  }
  const whole = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: WHOLE, ...window, qtyCash: 450 } });
  const wb = whole.json() as Body;
  assert.equal(wb.ok, true, whole.body);
  assert.equal(wb.market.sizing.entryQtyStep, 1);
  for (const trade of wb.trades) assert.equal(trade.qty, Math.floor(trade.qty));
  assert.deepEqual(queries, []);
});

test("a Pine strategy runs on OANDA EUR/USD: buys at the ask, sells at the bid, across weekends", async (t) => {
  const { app, queries } = await server(t);
  // Cash 930 (the route default), not the whole 1000 capital: sized at the signal close, an entry filled at the ask
  // after a gap can cost more than 1000, and TradingView "will not enter a trade if it does not have sufficient
  // capital" (support 43000478450) — the emulator skips it (PINEFIX-01 review).
  const res = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: EURUSD, ...window, qtyCash: 930, slippageTicks: 0 } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as Body;
  assert.equal(body.ok, true, JSON.stringify(body.errors));
  assert.ok(body.trades.length > 5);
  assert.equal(body.market.fee.appliedPct, 0);
  assert.equal(body.market.spread.basis, "oanda_bid_ask_at_bar_open");
  for (const trade of body.trades) {
    // The fixture's mid open is fxMid(t) − 0.0002; the fill adds half OANDA's spread at that bar.
    assert.ok(Math.abs(trade.entryPrice - (fxMid(trade.entryTime) - 0.0002 + fxHalf(trade.entryTime))) < 1e-12,
      `entry at the ask ${new Date(trade.entryTime).toISOString()}`);
    assert.equal(trade.qty, Math.floor(trade.qty), "whole units");
  }
  assert.deepEqual(queries, []);
});

test("a Pine strategy on a market no backtest runs on is refused in a sentence", async (t) => {
  const { app } = await server(t);
  const res = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: "instrument:v1:NASDAQ:stock:NOPE:USD:USD:cash", ...window } });
  assert.equal(res.statusCode, 404, res.body);
  assert.equal(res.json().code, "pine_strategy_market");
  assert.match(res.json().error, /is not a market this server can find/);
});

// ── Review H1: warm-up in bars of trading time ──────────────────────────────

/** Enters on the bar at `at` only if exactly `n` bars precede it, and closes on the next bar. */
const COUNTS = (at: number, n: number) => `//@version=5\nstrategy("w")\nif time == ${at} and bar_index == ${n}\n`
  + `    strategy.entry("L", strategy.long)\nif time > ${at}\n    strategy.close("L")`;

test("H1: a Pine strategy on AAPL 1m sees 1500 bars of warm-up before a Tuesday start, after the MLK weekend", async (t) => {
  const { app } = await server(t);
  // 14:30Z Tuesday 20 Jan is the first bar of the run. Before it: Fri 16, Thu 15, Wed 14 Jan (3 × 390 = 1170)
  // and the last 330 minutes of Tue 13 Jan = 1500.
  const first = Date.parse("2026-01-20T14:30:00Z");
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: COUNTS(first, 1500), symbol: AAPL,
    timeframe: "1m", startTime: "2026-01-20T00:00:00.000Z", endTime: "2026-01-21T00:00:00.000Z", qtyCash: 450 } });
  const body = res.json() as Body;
  assert.equal(body.ok, true, res.body);
  assert.equal(body.trades.length, 1, "bar_index was 1500 on the first bar of the run");
  assert.equal(body.market.warmupShortened, undefined);
});

test("H1: a Pine strategy on EUR/USD 1h sees 1500 bars of warm-up; on AAPL 1h it says history ran out", async (t) => {
  const { app } = await server(t);
  const start = Date.parse("2026-01-20T00:00:00Z"); // Monday 19:00 New York: OANDA is open
  const fx = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: COUNTS(start, 1500), symbol: EURUSD,
    timeframe: "1h", startTime: "2026-01-20T00:00:00.000Z", endTime: "2026-01-22T00:00:00.000Z", qtyCash: 1000 } });
  const fb = fx.json() as Body;
  assert.equal(fb.ok, true, fx.body);
  assert.equal(fb.trades.length, 1, "bar_index was 1500 on the first bar of the run");
  // The fixture's stock history starts 1 Aug 2025: 117 trading days to 16 Jan, two of them 13:00 closes,
  // 115 × 7 + 2 × 4 = 813 1h bars — fewer than 1500, and the result says so.
  const st = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: STRATEGY, symbol: AAPL,
    timeframe: "1h", startTime: "2026-01-20T00:00:00.000Z", endTime: "2026-01-28T00:00:00.000Z", qtyCash: 450 } });
  const sb = st.json() as Body;
  assert.equal(sb.ok, true, st.body);
  assert.match(sb.market.warmupShortened.reason, /has only 813 1h bars of AAPL before this run's start, and the strategy asks for 1500/);
});

// ── Review H2: a split inside the run ───────────────────────────────────────

const EX_DATE = "2026-01-21";
const EX_MS = Date.parse("2026-01-21T14:30:00Z");
/** The fixture with a 4:1 split on 21 Jan: raw prices from that open on are a quarter. */
function splitDeps(dataQuality: "complete" | "incomplete") {
  const base = equityDeps({ base: 100 });
  return { ...base,
    bars: async (...args: Parameters<typeof base.bars>) => (await base.bars(...args)).map((bar) => bar.openTime >= EX_MS
      ? { ...bar, open: bar.open / 4, high: bar.high / 4, low: bar.low / 4, close: bar.close / 4 } : bar),
    corporateActions: async () => [{ id: "split-1", canonicalInstrumentId: AAPL, providerSymbol: "AAPL", type: "split" as const,
      exDate: EX_DATE, processDate: EX_DATE, dataQuality, splitRatio: 4 }] };
}

test("H2: a Pine buy-and-hold across a 4:1 split earns the split-adjusted return, not a 75% loss", async (t) => {
  const { app } = await server(t, splitDeps("complete"));
  const signalIn = Date.parse("2026-01-14T14:30:00Z"); const signalOut = Date.parse("2026-01-23T14:30:00Z");
  const source = `//@version=5\nstrategy("hold")\nif time == ${signalIn}\n    strategy.entry("L", strategy.long)\n`
    + `if time == ${signalOut}\n    strategy.close("L")`;
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source, symbol: AAPL, timeframe: "1h",
    startTime: "2026-01-12T00:00:00.000Z", endTime: "2026-01-28T00:00:00.000Z", qtyCash: 1000, slippageTicks: 0 } });
  const body = res.json() as Body & { trades: { pnl: number; pnlPct: number }[] };
  assert.equal(body.ok, true, res.body);
  assert.equal(body.trades.length, 1);
  const [trade] = body.trades;
  // Fills at the next 1h bar's open, the open of its first 15m bar: fixture open = price(t) − 0.05.
  // Split-adjusted, every price before 21 Jan is a quarter of raw; after it raw is already a quarter.
  const entry = (price(Date.parse("2026-01-14T15:30:00Z"), 100) - 0.05) / 4;
  const exit = (price(Date.parse("2026-01-23T15:30:00Z"), 100) - 0.05) / 4;
  const expectedPct = (exit / entry - 1) * 100;
  assert.ok(Math.abs(trade!.entryPrice - entry) < 1e-9, `entry ${trade!.entryPrice} vs ${entry}`);
  assert.ok(Math.abs(trade!.exitPrice - exit) < 1e-9, `exit ${trade!.exitPrice} vs ${exit}`);
  assert.ok(Math.abs(trade!.pnlPct - expectedPct) < 1e-6, `${trade!.pnlPct}% vs ${expectedPct}%`);
  assert.ok(Math.abs(trade!.pnl - trade!.qty * (exit - entry)) < 1e-6, "no commission at Alpaca, no slippage asked");
  assert.ok(Math.abs(expectedPct) < 15, `the fixture's own move is small (${expectedPct.toFixed(2)}%), nothing like −75%`);
  assert.equal(body.market.adjustment, "split");
});

test("H2: a split the provider marks incomplete is refused in a sentence on Pine", async (t) => {
  const { app } = await server(t, splitDeps("incomplete"));
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: STRATEGY, symbol: AAPL, timeframe: "1h",
    startTime: "2026-01-12T00:00:00.000Z", endTime: "2026-01-28T00:00:00.000Z" } });
  assert.equal(res.statusCode, 422, res.body);
  assert.equal(res.json().code, "pine_strategy_market");
  assert.match(res.json().error, /AAPL has a split on 2026-01-21 that the provider marks as incomplete, so split-adjusted prices across that date cannot be built/);
});
