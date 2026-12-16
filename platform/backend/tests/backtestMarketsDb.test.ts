/**
 * RESBT-01 end to end against a real PostgreSQL: a backtest and a bounded
 * settings search on Coinbase BTC-USD are queued through the real routes,
 * simulated by the real worker and engine, and read back — with the market
 * as recorded fixtures behind the real official-spot adapter, registry and
 * candle cache (no network). Also: the refusals before queueing, the venue
 * fee default, a cancel that stops an in-flight download, and the form's
 * market suggestions on a 451 host.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_backtest_markets`;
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
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const OKX = "instrument:v1:OKX:spot:BTC:USDT:USDT:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";

test("backtests and searches on Coinbase: queue, run, read back, refuse, cancel", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { backtestRoutesFor } = await import("../src/api/routes/backtests");
  const { executeBacktest } = await import("../src/engine/backtester");
  const { researchMarkets } = await import("../src/api/researchMarkets");
  const worker = await import("../src/engine/worker");
  const { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } = await import("../src/market/officialSpotAdapters");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { INTERVAL_MS } = await import("../src/types/market");
  type Candle = import("../src/types/market").Candle;
  type Interval = import("../src/types/market").Interval;
  after(() => closePool());
  await migrate();
  const { rows: [account] } = await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ('Fixture account', 'user') RETURNING id");
  const USER = account!.id;

  const H = INTERVAL_MS["1h"];
  const BASE = Date.UTC(2026, 5, 1);
  const lists: string[] = [];
  const fetches: { providerId: string; interval: Interval; startMs: number }[] = [];
  let hang: { started: () => void } | null = null;
  const makeRegistry = () => {
    const registry = new ProviderRegistry();
    for (const id of ["coinbase-spot", "okx-spot", "kraken-spot"]) {
      const definition = OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === id)!;
      const symbol = id === "coinbase-spot" ? "BTC-USD" : id === "kraken-spot" ? "XBT/USD" : "BTC-USDT";
      registry.register(createOfficialSpotAdapter(definition, {
        list: async () => {
          lists.push(id);
          const [b, q] = symbol.split(/[-/]/);
          return [{ symbol, base: b!, quote: q!, active: true, priceTick: 0.01, quantityLot: 0.00000001 }];
        },
        candles: async (providerSymbol, interval, startMs, endMs, signal) => {
          fetches.push({ providerId: id, interval, startMs });
          if (hang) {
            hang.started();
            await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("download aborted")), { once: true }));
          }
          const step = INTERVAL_MS[interval];
          const rows: Candle[] = [];
          for (let ts = Math.max(BASE, Math.ceil(startMs / step) * step); ts <= endMs; ts += step) {
            const i = (ts - BASE) / H;
            const close = 100 + 10 * Math.sin(i / 25) + i * 0.01;
            rows.push({ symbol: providerSymbol, interval, openTime: ts, closeTime: ts + step - 1,
              open: close - 0.2, high: close + 0.6, low: close - 0.6, close, volume: 10 });
          }
          return rows;
        },
        tickers: async () => [],
      }));
    }
    return registry;
  };
  const registry = makeRegistry();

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
  const window = {
    timeframe: "1h", startTime: new Date(BASE + 3000 * H).toISOString(), endTime: new Date(BASE + 3200 * H).toISOString(),
  };
  const run = (reg = registry) => worker.processNextBacktest(QUIET,
    (job, log, options) => executeBacktest(job, log, { ...options, registry: reg }), 25);

  await t.test("a Coinbase backtest is queued on its exact id, charged Coinbase's fee, and runs on Coinbase bars", async () => {
    const created = await post("/api/backtests", { strategyKey: "msb_st", symbol: COINBASE, ...window, params: { qty_cash: 100 } });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().symbol, COINBASE);
    assert.equal(created.json().commissionPct, 0.6, "Coinbase's taker fee, not Binance's 0.1 %");

    assert.equal(await run(), true);
    const done = await get(`/api/backtests/${created.json().id}`);
    assert.equal(done.status, "done", done.error);
    assert.equal(done.resultProvenance.dataSource.venueId, "COINBASE");
    assert.equal(done.resultProvenance.dataSource.providerSymbol, "BTC-USD");
    assert.equal(done.resultProvenance.costs.fee.basis, "venue_default_taker");
    assert.ok(fetches.every((f) => f.providerId === "coinbase-spot"));
  });

  await t.test("refusals happen before anything is queued", async () => {
    const before = lists.length;
    // RESBT-02: stocks and FX run now; a dated future is still refused in one sentence.
    const future = await post("/api/backtests", { strategyKey: "msb_st", symbol: "instrument:v1:CME:future:ES:USD:USD:dated-20270319", ...window });
    assert.equal(future.statusCode, 422);
    assert.match(future.json().error, /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a dated futures contract\.$/);
    const perp = await post("/api/optimizer/runs/preview", { strategyKey: "msb_st",
      symbol: "instrument:v1:BYBIT:perpetual:BTC:USDT:USDT:perpetual", ...window,
      varied: [{ key: "st_period", values: [10, 12] }] }, USER);
    assert.equal(perp.statusCode, 422);
    assert.match(perp.json().error, /is a perpetual futures contract/);
    assert.equal(lists.length, before, "no market list was read for a refused class");

    const btcFilter = await post("/api/backtests", { strategyKey: "ma_rr_v9", symbol: COINBASE, ...window,
      params: { btcEnable: true, qty_cash: 100 } });
    assert.equal(btcFilter.statusCode, 422);
    assert.match(btcFilter.json().error, /BTCUSDT on Binance \(the BTC filter\)/);

    const noFee = await post("/api/backtests", { strategyKey: "msb_st", symbol: OKX, ...window, params: { qty_cash: 100 } });
    assert.equal(noFee.statusCode, 400);
    assert.match(noFee.json().error, /No default fee is on file for OKX/);

    const { rows } = await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests WHERE status = 'queued'");
    assert.equal(rows[0]!.n, 0);
  });

  await t.test("a cancel stops a run that is waiting on its download", async () => {
    const created = await post("/api/backtests", { strategyKey: "msb_st", symbol: COINBASE, ...window,
      startTime: new Date(BASE + 3100 * H).toISOString(), params: { qty_cash: 100 } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string;
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => { started = resolve; });
    hang = { started };
    // A fresh registry, so the candle cache cannot answer from bars already held.
    const running = run(makeRegistry());
    await downloading;
    const queuedOrRunning = await get(`/api/backtests/${id}`);
    assert.equal(queuedOrRunning.status, "running", "no fake progress: it is running, not done");
    const cancel = await post(`/api/backtests/${id}/cancel`, {});
    assert.equal(cancel.statusCode, 202);
    await running;
    hang = null;
    const ended = await get(`/api/backtests/${id}`);
    assert.equal(ended.status, "error");
    assert.equal(ended.endReason, "cancelled");
    assert.match(ended.error, /Cancelled while it was running/);
  });

  await t.test("a 2×2 search on Coinbase ranks four settings computed on one dataset", async () => {
    const request = { strategyKey: "msb_st", symbol: COINBASE, ...window, baseParams: { qty_cash: 100, qty_pct_equity: 0 },
      varied: [{ key: "st_period", values: [10, 12] }, { key: "st_mult", values: [3, 4] }], budget: 4,
      objective: { minTrades: 0 } };
    const preview = await post("/api/optimizer/runs/preview", request, USER);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().total, 4);
    assert.equal(preview.json().commissionPct, 0.6);
    assert.equal(preview.json().dataSource.venueLabel, "Coinbase");

    const created = await post("/api/optimizer/runs", request, USER);
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().inputs.dataset.provider, "coinbase-spot");
    assert.equal(created.json().inputs.dataset.symbol, COINBASE);
    assert.equal(created.json().inputs.config.commissionPct, 0.6);
    const runId = created.json().run.id as string;
    const progress0 = (await get(`/api/optimizer/runs/${runId}`, USER)).progress;
    assert.equal(progress0.finished, 0);
    assert.equal(progress0.waiting, 4, "queued, not reported as progressing");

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
    assert.ok(rows.every((r) => r.symbol === COINBASE && r.venue === "COINBASE"));
  });

  await t.test("on a 451 host the forms default to a reachable venue; with Binance reachable they keep Binance", async () => {
    const reach = (state: "reachable" | "refused_here") => async () => ({
      provider: "binance-spot" as const, label: "Binance Spot", host: "api.binance.com", state,
      sentence: state === "reachable" ? null : "refused", detail: null, checkedAt: new Date().toISOString(),
    });
    const refused = await researchMarkets(registry, reach("refused_here"));
    assert.equal(refused.defaultMarket?.symbol, COINBASE);
    assert.match(refused.defaultMarket!.reason, /Binance refuses .* Coinbase BTC\/USD is chosen instead/);
    assert.deepEqual(refused.suggestions.map((s) => s.symbol), [COINBASE, KRAKEN]);
    assert.equal(refused.fees.COINBASE!.takerPct, 0.6);
    const reachable = await researchMarkets(registry, reach("reachable"));
    assert.equal(reachable.defaultMarket, null);
  });

  /*
   * Review F2: a strategy that reads bars finer than the chart (ma_rr_v9 at 1h
   * reads 1m, 5m and 15m) was accepted on Kraken, whose 1m history is twelve
   * hours, and then failed every run. Every feed's history is checked first.
   */
  await t.test("every feed the strategy reads is checked against the venue's history before queueing", async () => {
    const hour = Math.floor(Date.now() / H) * H;
    const recent = { timeframe: "1h", startTime: new Date(hour - 5 * 24 * H).toISOString(), endTime: new Date(hour - 24 * H).toISOString() };
    const single = await post("/api/backtests", { strategyKey: "ma_rr_v9", symbol: KRAKEN, ...recent, params: { qty_cash: 100 } });
    assert.equal(single.statusCode, 422, single.body);
    assert.match(single.json().error, /reads 1m bars.*Kraken Spot keeps only its most recent 720 1m bars \(about 12 hours, from /);
    const search = await post("/api/optimizer/runs/preview", { strategyKey: "ma_rr_v9", symbol: KRAKEN, ...recent,
      baseParams: { qty_cash: 100, qty_pct_equity: 0 }, varied: [{ key: "rrRatio", values: [1, 2] }] }, USER);
    assert.equal(search.statusCode, 422, search.body);
    assert.match(search.json().error, /reads 1m bars/);
    // A strategy whose feeds fit (msb_st: 1h and 4h) is still accepted.
    const fits = await post("/api/optimizer/runs/preview", { strategyKey: "msb_st", symbol: KRAKEN, ...recent,
      baseParams: { qty_cash: 100, qty_pct_equity: 0 }, varied: [{ key: "st_period", values: [10, 12] }] }, USER);
    assert.equal(fits.statusCode, 200, fits.body);
    const { rows } = await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests WHERE status = 'queued'");
    assert.equal(rows[0]!.n, 0, "nothing was queued");
  });

  /*
   * Review F1: on a venue that keeps only recent history, a combination run
   * an hour later used to load a shorter warm-up than the first one while the
   * search still called its dataset consistent. The warm-up start is fixed
   * when the search is created, so every combination loads the same bars.
   */
  await t.test("a Kraken search loads the same warm-up in every combination, however late each runs", async () => {
    const hour = Math.floor(Date.now() / H) * H;
    const request = { strategyKey: "msb_st", symbol: KRAKEN, timeframe: "1h",
      startTime: new Date(hour - 10 * 24 * H).toISOString(), endTime: new Date(hour - 24 * H).toISOString(),
      baseParams: { qty_cash: 100, qty_pct_equity: 0 },
      varied: [{ key: "st_period", values: [10, 12] }, { key: "st_mult", values: [3, 4] }], budget: 4, objective: { minTrades: 0 } };
    const created = await post("/api/optimizer/runs", request, USER);
    assert.equal(created.statusCode, 201, created.body);
    const runId = created.json().run.id as string;
    // Each combination runs one hour later than the one before.
    let offset = 0;
    let n = 0;
    while (n < 10 && await worker.processNextBacktest(QUIET, (job, log, options) =>
      executeBacktest(job, log, { ...options, registry, nowMs: Date.now() + (offset++) * H }), 25)) n += 1;
    assert.equal(n, 4);
    const { rows } = await query<{ status: string; error: string | null; feeds: unknown }>(
      `SELECT status, error, result_provenance->'dataset'->'feeds' AS feeds FROM backtests
        WHERE optimization_run_id = $1 ORDER BY optimization_ordinal`, [runId]);
    assert.ok(rows.every((r) => r.status === "done"), JSON.stringify(rows.map((r) => r.error)));
    for (const r of rows.slice(1)) assert.deepEqual(r.feeds, rows[0]!.feeds, "every combination loaded the same candles, warm-up included");
  });
});
