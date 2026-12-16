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

test("backtests and searches on a U.S. stock and on OANDA FX: queue, run, read back", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutesFor } = await import("../src/api/routes/backtests");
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
  registry.register(configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fxHttp()));

  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(optimizerRunRoutesFor(registry));
  await app.register(backtestRoutesFor(registry));
  t.after(() => app.close());

  const post = (url: string, payload: object, as?: string) =>
    app.inject({ method: "POST", url, payload, headers: as ? { "x-test-user": as } : {} });
  const get = async (url: string, as?: string) =>
    (await app.inject({ method: "GET", url, headers: as ? { "x-test-user": as } : {} })).json();
  const window = { timeframe: "1h", startTime: "2026-01-05T00:00:00.000Z", endTime: "2026-01-30T00:00:00.000Z" };
  const run = () => worker.processNextBacktest(QUIET,
    (job, log, options) => executeBacktest(job, log, { ...options, registry }), 25);

  for (const [symbol, venue, label] of [[AAPL, "NASDAQ", "Nasdaq"], [EURUSD, "OANDA", "OANDA"]] as const) {
    await t.test(`${label}: a backtest is queued on the exact id with the venue's zero commission and runs`, async () => {
      const created = await post("/api/backtests", { strategyKey: "msb_st", symbol, ...window, params: { qty_cash: 500 } });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json().symbol, symbol);
      assert.equal(created.json().commissionPct, 0, "no commission at Alpaca or OANDA (spread charged separately on FX)");
      assert.equal(await run(), true);
      const done = await get(`/api/backtests/${created.json().id}`);
      assert.equal(done.status, "done", done.error);
      assert.equal(done.resultProvenance.dataSource.venueId, venue);
      assert.equal(done.resultProvenance.costs.fee.basis, "venue_default_taker");
      if (venue === "OANDA") assert.equal(done.resultProvenance.costs.spread.basis, "oanda_bid_ask_at_bar_open");
      assert.ok(done.metrics, "metrics stored");
    });

    await t.test(`${label}: a 2×2 search ranks four settings computed on one dataset`, async () => {
      const request = { strategyKey: "msb_st", symbol, ...window, baseParams: { qty_cash: 500, qty_pct_equity: 0 },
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
});
