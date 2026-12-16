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
import { equityDeps, fxHalf, fxHttp, fxMid } from "./support/sessionMarkets";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const WHOLE = "instrument:v1:NYSE:stock:WHL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
/** Enters every tenth bar and closes five bars later, so trades open and close on any series. */
const STRATEGY = '//@version=5\nstrategy("s")\nif bar_index % 10 == 3\n    strategy.entry("L", strategy.long)\nif bar_index % 10 == 8\n    strategy.close("L")';

async function server(t: TestContext) {
  const queries: string[] = [];
  t.mock.method(pool, "query", async (sql: string) => { queries.push(sql); throw new Error("reached the Binance store"); });
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(equityDeps({ base: 100 })));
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

test("a Pine strategy runs on a stock chart: regular-session raw bars, no commission, whole shares where Alpaca says so", async (t) => {
  const { app, queries } = await server(t);
  const res = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: AAPL, ...window, qtyCash: 450 } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as Body;
  assert.equal(body.ok, true, JSON.stringify(body.errors));
  assert.ok(body.trades.length > 0);
  assert.equal(body.market.fee.appliedPct, 0);
  assert.equal(body.market.accountCurrency, "USD");
  assert.match(body.market.prices, /regular session, raw/);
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
  const res = await app.inject({ method: "POST", url: "/api/pine/run",
    payload: { source: STRATEGY, symbol: EURUSD, ...window, qtyCash: 1000, slippageTicks: 0 } });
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
