/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RESBT-02 end to end against a real PostgreSQL: a backtest and a 2×2
 * settings search on a U.S. stock (Alpaca) and on OANDA EUR/USD, queued
 * through the real routes, simulated by the real worker and engine, and read
 * back. The markets are the real Alpaca and OANDA adapters over in-memory
 * fixtures (`support/sessionMarkets.ts`); nothing reaches a network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_session_markets`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const QUIET = { info: () => {}, error: () => {} };
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
/** RESBT-03: OANDA gold, on OANDA's metals week. */
const XAU = "instrument:v1:OANDA:commodity:XAU:USD:USD:cash";

test("backtests and searches on a U.S. stock and on OANDA FX: queue, run, read back", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutesFor } = await import("../src/api/routes/backtests");
  const { stressRoutesFor } = await import("../src/api/routes/stress");
  const { executeBacktest } = await import("../src/engine/backtester");
  const worker = await import("../src/engine/worker");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { createAlpacaUsEquityAdapter } = await import("../src/market/alpacaEquitiesAdapter");
  const { configuredOandaPracticeAdapter } = await import("../src/market/oandaV20");
  const { oandaFxPracticeAdapter } = await import("../src/market/officialTraditionalAdapters");
  const { equityDeps, fxHttp } = await import("./support/sessionMarkets");
  after(() => closePool());
  await migrate();
  const { rows: [account] } = await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ('Fixture account', 'user') RETURNING id");
  const USER = account!.id;

  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(equityDeps()));
  registry.register(configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fxHttp({ metals: true })));

  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(optimizerRunRoutesFor(registry));
  await app.register(backtestRoutesFor(registry));
  await app.register(stressRoutesFor(registry));
  t.after(() => app.close());

  const post = (url: string, payload: object, as?: string) =>
    app.inject({ method: "POST", url, payload, headers: as ? { "x-test-user": as } : {} });
  const get = async (url: string, as?: string) =>
    (await app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} })).json();
  const window = { timeframe: "1h", startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z" };
  const run = () => worker.processNextBacktest(QUIET,
    (job, log, options) => executeBacktest(job, log, { ...options, registry }), 25);

  for (const [symbol, venue, label] of [[AAPL, "NASDAQ", "Nasdaq"], [EURUSD, "OANDA", "OANDA"], [XAU, "OANDA", "OANDA gold"]] as const) {
    // Gold costs ~$2,650 an ounce and OANDA trades whole ounces: a larger account, so the run trades.
    const sizing = symbol === XAU ? { initialCapital: 100_000, qty_cash: 10_000 } : { initialCapital: 1000, qty_cash: 500 };
    await t.test(`${label}: a backtest is queued on the exact id with the venue's zero commission and runs`, async () => {
      const created = await post("/api/backtests", { strategyKey: "msb_st", symbol, ...window,
        initialCapital: sizing.initialCapital, params: { qty_cash: sizing.qty_cash } });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json().symbol, symbol);
      assert.equal(created.json().commissionPct, 0, "no commission at Alpaca or OANDA (spread charged separately on FX)");
      assert.equal(await run(), true);
      const done = await get(`/api/backtests/${created.json().id}`);
      assert.equal(done.status, "done", done.error);
      assert.equal(done.resultProvenance.dataSource.venueId, venue);
      assert.equal(done.resultProvenance.costs.fee.basis, "venue_default_taker");
      if (venue === "OANDA") assert.equal(done.resultProvenance.costs.spread.basis, "oanda_bid_ask_at_bar_open");
      if (symbol === XAU) {
        assert.equal(done.resultProvenance.sessionMode, "oanda_metals_week");
        assert.ok(done.metrics.totalTrades > 0, "gold trades in whole ounces");
      }
      assert.ok(done.metrics, "metrics stored");
    });

    await t.test(`${label}: a 2×2 search ranks four settings computed on one dataset`, async () => {
      const request = { strategyKey: "msb_st", symbol, ...window, initialCapital: sizing.initialCapital,
        baseParams: { qty_cash: sizing.qty_cash, qty_pct_equity: 0 },
        varied: [{ key: "st_period", values: [10, 12] }, { key: "st_mult", values: [3, 4] }], budget: 4,
        objective: { minTrades: 0 } };
      const preview = await post("/api/optimizer/runs/preview", request, USER);
      assert.equal(preview.statusCode, 200, preview.body);
      assert.equal(preview.json().total, 4);
      assert.equal(preview.json().commissionPct, 0);
      const created = await post("/api/optimizer/runs", request, USER);
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json().inputs.dataset.symbol, symbol);
      const runId = created.json().run.id as string;
      let n = 0;
      while (n < 10 && await run()) n += 1;
      assert.equal(n, 4);
      const finished = await get(`/api/optimizer/runs/${runId}`, USER);
      assert.equal(finished.run.status, "done");
      assert.equal(finished.progress.done, 4, JSON.stringify(finished.rows.map((r: { error?: string }) => r.error)));
      assert.equal(finished.dataset.consistent, true);
      assert.equal(finished.rows.length, 4);
      const { rows } = await query<{ symbol: string; venue: string }>(
        `SELECT symbol, result_provenance->'dataSource'->>'venueId' AS venue FROM backtests WHERE optimization_run_id = $1`, [runId]);
      assert.ok(rows.every((r) => r.symbol === symbol && r.venue === venue));
    });
  }

  await t.test("Stress: an OANDA benchmark's weekends are not gaps, and a stock strategy runs through its worst windows", async () => {
    const found = await post("/api/stress/windows", { benchmarkSymbol: EURUSD, benchmarkInterval: "1h",
      startTime: window.startTime, endTime: window.endTime, method: "worst_return", lengthBars: 48, topN: 2 });
    assert.equal(found.statusCode, 200, found.body);
    assert.equal(found.json().windows.length, 2);
    for (const w of found.json().windows) assert.equal(w.integrity.status, "complete", JSON.stringify(w.integrity));
    assert.equal(found.json().discovery.benchmark.symbol, EURUSD);
    assert.equal(found.json().discovery.benchmark.providerId, "oanda-v20-fx-practice");
    assert.equal(found.json().discovery.benchmark.market, undefined, "the resolved market is not stored");

    const created = await post("/api/stress/runs", { strategyKey: "msb_st", symbol: AAPL, timeframe: "1h",
      params: { qty_cash: 500 }, benchmarkSymbol: AAPL, benchmarkInterval: "1h",
      startTime: window.startTime, endTime: window.endTime, method: "deepest_drawdown", lengthBars: 14, topN: 2 });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().symbol, AAPL);
    assert.equal(Number(created.json().commissionPct), 0, "Alpaca's commission, not Binance's 0.1 %");
    let n = 0;
    while (n < 5 && await run()) n += 1;
    assert.equal(n, 2);
    const detail = await get(`/api/stress/runs/${created.json().id}`);
    assert.equal(detail.status, "done", JSON.stringify(detail.results.map((r: any) => r.backtest?.error)));
    for (const r of detail.results) {
      assert.equal(r.backtest.status, "done");
      assert.ok(r.target, "the stock's own buy-and-hold over the window is read through the canonical service");
    }
    const path = await get(`/api/stress/runs/${created.json().id}/benchmark`);
    assert.ok(path.path.length > 10, "the benchmark path is drawn");

    // RESBT-03: gold as benchmark and traded market; the metals week's daily break and weekends are not gaps.
    const gold = await post("/api/stress/windows", { benchmarkSymbol: XAU, benchmarkInterval: "1h",
      startTime: window.startTime, endTime: window.endTime, method: "worst_return", lengthBars: 46, topN: 2 });
    assert.equal(gold.statusCode, 200, gold.body);
    for (const w of gold.json().windows) assert.equal(w.integrity.status, "complete", JSON.stringify(w.integrity));
    const goldRun = await post("/api/stress/runs", { strategyKey: "msb_st", symbol: XAU, timeframe: "1h",
      initialCapital: 100_000, params: { qty_cash: 10_000 }, benchmarkSymbol: XAU, benchmarkInterval: "1h",
      startTime: window.startTime, endTime: window.endTime, method: "deepest_drawdown", lengthBars: 46, topN: 1 });
    assert.equal(goldRun.statusCode, 201, goldRun.body);
    assert.equal(Number(goldRun.json().commissionPct), 0, "OANDA: no commission, the spread is charged");
    n = 0;
    while (n < 5 && await run()) n += 1;
    assert.equal(n, 1);
    const goldDetail = await get(`/api/stress/runs/${goldRun.json().id}`);
    assert.equal(goldDetail.status, "done", JSON.stringify(goldDetail.results.map((r: any) => r.backtest?.error)));
    assert.ok(goldDetail.results[0].target, "gold's own buy-and-hold over the window");

    const refused = await post("/api/stress/windows", { benchmarkSymbol: "instrument:v1:CME:future:ES:USD:USD:dated-20270319",
      benchmarkInterval: "1h", startTime: window.startTime, endTime: window.endTime, method: "worst_return", lengthBars: 24, topN: 1 });
    assert.equal(refused.statusCode, 422);
    assert.match(refused.json().error, /is a dated futures contract/);
  });
});
