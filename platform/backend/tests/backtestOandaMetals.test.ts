/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-03: OANDA gold (XAU/USD, an OANDA `commodity`) runs a native backtest
 * and a Pine strategy on OANDA's metals week, as FX does on its own week:
 * mid bars, half the bid/ask spread on every fill, quote USD, whole units.
 *
 * The real OANDA adapter over the deterministic fixture in
 * `support/sessionMarkets.ts` (no network, no DB). The fixture writes the
 * metals hours out on its own (`metalsOpenAt`: Sunday 18:00 to Friday 17:00
 * New York, closed 17:00–18:00 every weekday), and every expected figure is
 * counted by hand from those hours and the fixture's price formulas.
 * January 2026 is EST: New York = UTC − 5.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { executeBacktest } from "../src/engine/backtester";
import {
  BacktestMarketError, classifyBacktestMarket, forgetRememberedReads, readSpotFeed, resolveSpotMarket, weeklySessionOpen,
} from "../src/engine/marketSource";
import { checkBacktestMarket } from "../src/api/backtestMarket";
import { pineRoutesFor } from "../src/api/routes/pine";
import { executePineCombination } from "../src/pine/searchCombination";
import { OANDA_METALS_SESSIONS } from "../src/market/officialTraditionalAdapters";
import { pool } from "../src/db/pool";
import { config } from "../src/config";
import { ADMIN_USER_ID } from "../src/repositories/users";
import { fxHttp, fxRegistry, goldHalf, goldMid, metalsOpenAt, NOW } from "./support/sessionMarkets";
import type { BacktestRow } from "../src/types/backtest";

const MIN = 60_000;
const H = 60 * MIN;
const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const metals = (missing?: (t: number) => boolean) => fxRegistry(fxHttp({ metals: true, ...(missing ? { missing } : {}) }));

async function feed(registry: ReturnType<typeof fxRegistry>, startIso: string, endIso: string, warmupBars = 0) {
  forgetRememberedReads();
  const market = await resolveSpotMarket(registry, XAU);
  const startMs = Date.parse(startIso);
  return readSpotFeed(registry, market, { interval: "1h", fromMs: startMs - warmupBars * H, startMs,
    endMs: Date.parse(endIso), nowMs: NOW, warmupBars });
}

function strategyOnlyDatabase(t: TestContext): void {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) {
      return { rows: [{ id: 7, key: "msb_st", name: "msb_st", description: null, pine_source: null }] };
    }
    throw new Error(`the canonical path reached the database: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
}

test("the metals week: open Sunday 18:00 to Friday 17:00 New York, closed 17:00–18:00 each weekday", () => {
  const open = weeklySessionOpen({ kind: "calendar", timezone: "America/New_York", calendarId: "OANDA_METALS_WEEK",
    supports24x7: false, weeklySessions: OANDA_METALS_SESSIONS });
  const cases: [string, boolean][] = [
    ["2026-01-11T22:59:00Z", false], // Sun 17:59
    ["2026-01-11T23:00:00Z", true],  // Sun 18:00
    ["2026-01-13T21:59:00Z", true],  // Tue 16:59
    ["2026-01-13T22:00:00Z", false], // Tue 17:00: the daily break
    ["2026-01-13T22:59:00Z", false], // Tue 17:59
    ["2026-01-13T23:00:00Z", true],  // Tue 18:00
    ["2026-01-16T21:59:00Z", true],  // Fri 16:59
    ["2026-01-16T22:00:00Z", false], // Fri 17:00: closed for the weekend
    ["2026-01-17T15:00:00Z", false], // Saturday
  ];
  for (const [at, expected] of cases) {
    assert.equal(open(Date.parse(at)), expected, at);
    assert.equal(metalsOpenAt(Date.parse(at)), expected, `${at} (fixture's own rule)`);
  }
});

test("XAU/USD resolves as an OANDA metal: USD amounts, whole units, OANDA's spread; other venues' commodities are refused", async () => {
  const market = await resolveSpotMarket(metals(), XAU);
  assert.equal(market.kind, "fx");
  assert.equal(market.session.mode, "oanda_metals_week");
  assert.equal(market.quoteAsset, "USD");
  assert.equal(market.tickSize, 0.001, "displayPrecision 3");
  assert.equal(market.sizing.entryQtyStep, 1);
  assert.match(market.sizing.note, /Whole units of XAU/);
  const refused = classifyBacktestMarket("instrument:v1:KRAKEN:commodity:XAU:USD:USD:cash");
  assert.equal(refused.ok, false);
  assert.match((refused as { error: string }).error,
    /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a commodity, and only OANDA metals come with the trading hours a backtest needs here\.$/);
  // Not on the connected account: not found, never substituted.
  await assert.rejects(resolveSpotMarket(fxRegistry(), XAU), (e: Error) => e instanceof BacktestMarketError && e.statusCode === 404);
});

test("one metals week holds 115 1h bars and none in the daily break", async () => {
  // Sun 18–24 (6) + Mon–Thu 00–17 and 18–24 (4 × 23) + Fri 00–17 (17) = 115.
  const out = await feed(metals(), "2026-01-11T00:00:00Z", "2026-01-17T00:00:00Z");
  assert.equal(out.candles.length, 115);
  assert.equal(iso(out.candles[0]!.openTime), "2026-01-11T23:00");
  assert.equal(iso(out.candles.at(-1)!.openTime), "2026-01-16T21:00");
  assert.ok(!out.candles.some((c) => new Date(c.openTime).getUTCHours() === 22), "no 17:00 New York bar");
  assert.equal(out.source.noTradeBars, undefined, "the break is closed time, not a missing bar");
  assert.equal(out.source.session, "oanda_metals_week");
});

test("warm-up is counted in metals bars: 200 before Tuesday 20 Jan start on Wednesday 7 Jan 07:00Z", async () => {
  // This week before Tue 00:00Z (Mon 19:00 NY): Sun 18–24 (6), Mon 00–17 (17), Mon 18:00 (1) = 24.
  // Week of 11 Jan: 115 (139). Back from Fri 9 Jan 17:00: Fri 17, Thu 18–24 6, Thu 17, Wed 18–24 6 (185),
  // and the last 15 hours of Wed 00–17 begin at 02:00 NY = 07:00Z.
  const out = await feed(metals(), "2026-01-20T00:00:00Z", "2026-01-22T00:00:00Z", 200);
  const before = out.candles.filter((c) => c.openTime < Date.parse("2026-01-20T00:00:00Z"));
  assert.equal(before.length, 200);
  assert.equal(iso(before[0]!.openTime), "2026-01-07T07:00");
  assert.equal(out.source.warmupShortened, undefined);
});

test("gaps follow the FX rules on the metals week: one hour no-trade, two around the break refused, Christmas closed", async () => {
  const one = await feed(metals((t) => t === Date.parse("2026-01-13T21:00:00Z")), "2026-01-12T00:00:00Z", "2026-01-15T00:00:00Z");
  assert.equal(one.source.noTradeBars?.count, 1);
  // 16:00 NY and 18:00 NY gone: the break between them is closed, but two open hours are missing.
  await assert.rejects(feed(metals((t) => t === Date.parse("2026-01-13T21:00:00Z") || t === Date.parse("2026-01-13T23:00:00Z")),
    "2026-01-12T00:00:00Z", "2026-01-15T00:00:00Z"),
  (e: Error) => e instanceof BacktestMarketError
      && /no bar from 2026-01-13T21:00 UTC to 2026-01-14T00:00 UTC, and the market was open then \(OANDA metals trade Sunday 18:00 to Friday 17:00/.test(e.message));
  // A 22-hour Wednesday outage is not a holiday (RESBT-04: metals holidays are U.S. market holidays).
  await assert.rejects(feed(metals((t) => t >= Date.parse("2026-01-14T00:00:00Z") && t < Date.parse("2026-01-14T22:00:00Z")),
    "2026-01-12T00:00:00Z", "2026-01-17T00:00:00Z"),
  (e: Error) => e instanceof BacktestMarketError && /taken as closed only on a U\.S\. market holiday/.test(e.message));
  // Christmas: nothing from Wed 24 Dec 18:00 to Thu 25 Dec 18:00 NY — 23 open hours (6 + 17), over 25 December.
  const xmas = await feed(metals((t) => t >= Date.parse("2025-12-24T23:00:00Z") && t < Date.parse("2025-12-25T23:00:00Z")),
    "2025-12-22T00:00:00Z", "2025-12-27T00:00:00Z");
  assert.deepEqual(xmas.source.closedDays?.map((d) => [iso(d.fromMs), iso(d.toMs)]), [["2025-12-24T22:00", "2025-12-25T23:00"]]);
  assert.match(xmas.source.closedDays![0]!.reason, /No 1h bar for 23 hours/);
});

test("a native XAU/USD backtest: every entry fills at the mid open plus half OANDA's spread, in whole ounces, in USD", async (t) => {
  strategyOnlyDatabase(t);
  const row = {
    id: "00000000-0000-4000-8000-000000000009", strategyId: 7, configId: null, symbol: XAU, timeframe: "1h",
    startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    params: { qty_cash: 10_000 }, initialCapital: 100_000, commissionPct: 0, slippageTicks: 0, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
  } as unknown as BacktestRow;
  const out = await executeBacktest(row, () => {}, { registry: metals(), nowMs: NOW });
  const p = out.provenance as Record<string, any>;
  assert.equal(p.canonicalInstrument, XAU);
  assert.equal(p.assetClass, "commodity");
  assert.equal(p.sessionMode, "oanda_metals_week");
  assert.equal(p.accountCurrency, "USD");
  assert.equal(p.priceBasis.execution, "mid ± half the bid/ask spread");
  assert.equal(p.costs.fee.appliedPct, 0);
  assert.equal(p.costs.spread.basis, "oanda_bid_ask_at_bar_open");
  assert.ok(out.trades.length > 0, "the fixture trades");
  let half = 0;
  const perEntry = new Map<number, number>();
  for (const trade of out.trades) {
    const at = trade.entryTime;
    assert.ok(metalsOpenAt(at), `entry inside metals hours: ${iso(at)}`);
    assert.ok(Math.abs(trade.entryPrice - (goldMid(at) - 0.4 + goldHalf(at))) < 1e-9, `entry at the ask ${iso(at)}`);
    assert.equal(trade.qty, Math.floor(trade.qty), "whole units");
    perEntry.set(at, (perEntry.get(at) ?? 0) + trade.qty);
    half += goldHalf(at) * trade.qty;
  }
  // msb_st exits in legs; each entry's legs add up to qty_cash 10,000 ÷ the ask, floored to whole ounces (no fee).
  for (const [at, qty] of perEntry) {
    if (out.openTrade && out.openTrade.entryTime === at) continue; // a still-open remainder is not a closed leg
    assert.equal(qty, Math.floor(10_000 / (goldMid(at) - 0.4 + goldHalf(at))), `entry ${iso(at)}`);
  }
  assert.ok(p.costs.spread.paid >= half - 1e-9);
});

test("the route check and a Pine strategy accept XAU/USD; the Pine trade's P/L is the hand-computed bid/ask round trip", async (t) => {
  const check = await checkBacktestMarket(metals(), { symbol: XAU, timeframe: "1h", startMs: Date.parse("2026-01-05T00:00:00Z"),
    commissionPct: undefined, binanceDefault: 0.1, feeds: [{ symbol: null, interval: "1h" }] });
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal((check as { commissionPct: number }).commissionPct, 0);

  t.mock.method(pool, "query", async () => { throw new Error("reached the Binance store"); });
  const previous = config.authEnabled;
  config.authEnabled = true;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(metals()));
  t.after(async () => { config.authEnabled = previous; await app.close(); t.mock.restoreAll(); forgetRememberedReads(); });
  const signalIn = Date.parse("2026-01-13T15:00:00Z"); const signalOut = Date.parse("2026-01-15T15:00:00Z");
  const source = `//@version=5\nstrategy("g")\nif time == ${signalIn}\n    strategy.entry("L", strategy.long)\n`
    + `if time == ${signalOut}\n    strategy.close("L")`;
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source, symbol: XAU, timeframe: "1h",
    startTime: "2026-01-12T00:00:00.000Z", endTime: "2026-01-17T00:00:00.000Z", initialCapital: 100_000, qtyCash: 10_000,
    slippageTicks: 0 } });
  const body = res.json() as { ok: boolean; trades: { entryPrice: number; exitPrice: number; qty: number; pnl: number }[];
    market: Record<string, any> };
  assert.equal(body.ok, true, res.body);
  assert.equal(body.trades.length, 1);
  // Fills at the next bar's open (16:00Z, 11:00 NY): buy at mid open + 0.15, sell at mid open − 0.15.
  const fillIn = Date.parse("2026-01-13T16:00:00Z"); const fillOut = Date.parse("2026-01-15T16:00:00Z");
  const entry = goldMid(fillIn) - 0.4 + 0.15;
  const exit = goldMid(fillOut) - 0.4 - 0.15;
  const qty = Math.floor(10_000 / entry);
  const [trade] = body.trades;
  assert.ok(Math.abs(trade!.entryPrice - entry) < 1e-9, `${trade!.entryPrice} vs ${entry}`);
  assert.ok(Math.abs(trade!.exitPrice - exit) < 1e-9, `${trade!.exitPrice} vs ${exit}`);
  assert.equal(trade!.qty, qty);
  assert.ok(Math.abs(trade!.pnl - qty * (exit - entry)) < 1e-6, `${trade!.pnl} vs ${qty * (exit - entry)}`);
  assert.equal(body.market.accountCurrency, "USD");
  assert.equal(body.market.spread.basis, "oanda_bid_ask_at_bar_open");
});

// ── UNITSKIP-01: an order below one whole ounce says so, on all three paths ──
// Gold is ~2,650 an ounce in the fixture; 1,000 per order buys 0.38 ounce, which floors to none.
// The account (100,000) could pay: the reason is the order size, never "the account held less".

test("UNITSKIP-01 a native XAU/USD run at 1,000 per order: 0 trades, and the reason is the order size below one ounce", async (t) => {
  strategyOnlyDatabase(t);
  const row = {
    id: "00000000-0000-4000-8000-000000000039", strategyId: 7, configId: null, symbol: XAU, timeframe: "1h",
    startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z",
    params: { qty_cash: 1_000 }, initialCapital: 100_000, commissionPct: 0, slippageTicks: 0, holdoutFraction: null,
    status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
    resultProvenance: null, segments: null, optimizationRunId: null,
  } as unknown as BacktestRow;
  const out = await executeBacktest(row, () => {}, { registry: metals(), nowMs: NOW });
  assert.equal(out.trades.length, 0);
  const truth = out.executionTruth;
  assert.equal(truth.skippedEntries, undefined, "the account could pay: nothing was unaffordable");
  const below = truth.belowOneUnit!;
  assert.ok(below && below.count > 0, "the skipped entries are recorded as below one unit");
  assert.equal(below.unit, "ounce");
  assert.equal(below.orderCash, 1_000);
  const at = below.firstMs;
  assert.ok(Math.abs(below.price - (goldMid(at) - 0.4 + goldHalf(at))) < 1e-9, "the first one's fill price, at the ask");
  assert.ok(Math.abs(below.unitCost - below.price) < 1e-9, "one ounce at that price, no fee here");
  assert.match(truth.noEntryReason ?? "", new RegExp(`^An order of 1,000 buys less than one whole ounce at 2,6\\d\\d, and this market `
    + `trades in whole ounces only, so (all ${below.count} entries were|1 entry was) skipped\\. Raise the order size to at least `
    + `${Math.ceil(below.unitCost).toLocaleString("en-US")} \\(one ounce at that price, fees included\\)\\.$`));
  assert.doesNotMatch(truth.noEntryReason ?? "", /held|margin/, "not the account's reason");
});

async function goldPineApp(t: TestContext) {
  t.mock.method(pool, "query", async () => { throw new Error("reached the Binance store"); });
  const previous = config.authEnabled;
  config.authEnabled = true;
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => { req.user = { id: ADMIN_USER_ID, role: "admin", sessionVersion: 1 }; });
  await app.register(pineRoutesFor(metals()));
  t.after(async () => { config.authEnabled = previous; await app.close(); t.mock.restoreAll(); forgetRememberedReads(); });
  return app;
}
const GOLD_CROSS = `//@version=5\nstrategy("g")\nfast = input.int(5, "Fast")\nslow = input.int(20, "Slow")\n`
  + `f = ta.sma(close, fast)\ns = ta.sma(close, slow)\nif ta.crossover(f, s)\n    strategy.entry("L", strategy.long)\n`
  + `if ta.crossunder(f, s)\n    strategy.close("L")`;

test("UNITSKIP-01 a Pine run on XAU/USD at 1,000 per order: the warning names the ounce, the price and the order size that buys one", async (t) => {
  const app = await goldPineApp(t);
  const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: GOLD_CROSS, symbol: XAU, timeframe: "1h",
    startTime: "2026-01-12T00:00:00.000Z", endTime: "2026-01-24T00:00:00.000Z", initialCapital: 100_000, qtyCash: 1_000,
    slippageTicks: 0 } });
  const body = res.json() as { ok: boolean; trades: unknown[]; meta: { warnings: { message: string }[] } };
  assert.equal(body.ok, true, res.body);
  assert.equal(body.trades.length, 0);
  const warning = body.meta.warnings.map((w) => w.message).find((m) => /skipped/.test(m)) ?? "";
  assert.match(warning, /^\d+ entr(y was|ies were) skipped: the order was for less than one whole ounce \(0\.3\d+ ounce at 2,6\d\d(\.\d+)?; this market trades in whole ounces\)\. Raise the order size to at least 2,6\d\d \(one ounce at that price, fees included\)\.$/);
  assert.ok(!body.meta.warnings.some((w) => /cost more than the cash available/.test(w.message)), "not the account's reason");
});

test("UNITSKIP-01 a Pine search setting on XAU/USD at 1,000 per order: its result says why it took nothing", async (t) => {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM optimization_runs WHERE id/.test(sql)) {
      // As found live: an account of 10,000, 1,000 per order.
      return { rows: [{ pine_source: GOLD_CROSS, pine_settings: { qtyCash: 1000, initialCapital: 10_000 }, pine_script_id: "s", pine_revision: "1", pine_name: "g" }] };
    }
    throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
  });
  t.after(() => { t.mock.restoreAll(); forgetRememberedReads(); });
  forgetRememberedReads();
  const row = {
    id: "00000000-0000-4000-8000-000000000049", strategyId: null, configId: null, symbol: XAU, timeframe: "1h",
    startTime: "2026-01-12T00:00:00.000Z", endTime: "2026-01-24T00:00:00.000Z", params: { fast: 5, slow: 20 },
    initialCapital: 100_000, commissionPct: 0, slippageTicks: 0, holdoutFraction: null, status: "running", error: null,
    metrics: null, equityCurve: null, engineFingerprint: null, resultProvenance: null, segments: null,
    optimizationRunId: "00000000-0000-4000-8000-0000000000ab", pineRevision: 1,
  } as unknown as BacktestRow;
  const out = await executePineCombination(row, () => {}, { registry: metals(), nowMs: NOW });
  assert.equal(out.metrics.totalTrades, 0);
  const below = out.executionTruth.belowOneUnit!;
  assert.ok(below && below.count > 0);
  assert.equal(below.unit, "ounce");
  assert.match(out.executionTruth.noEntryReason ?? "",
    /^An order of (999|1,00\d) buys less than one whole ounce at 2,6\d\d, and this market trades in whole ounces only, so .* skipped\. Raise the order size to at least 2,6\d\d \(one ounce at that price, fees included\)\.$/);
});
