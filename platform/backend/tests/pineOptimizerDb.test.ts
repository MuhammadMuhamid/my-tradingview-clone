/**
 * PINEOPT-01 end to end against a real PostgreSQL: a settings search over a
 * user's own Pine strategy() on the existing optimizer — queued through the
 * real routes, run by the real worker on the real Pine worker pool, over a
 * Coinbase market served by fixtures behind the real adapter and registry.
 *
 * The fixture is a triangle wave (100 → 110 → 100, 10 bars each way, open =
 * previous close), so a moving-average cross can be computed by hand:
 *
 *   fast = 1 (the close), slow = k. After a bottom at bar b the close is
 *   100 + j; the first j with close > SMA_k is 1 for k = 3 and 2 for k = 5
 *   (the window still holds falling bars). The entry is sized at that bar's
 *   close (1000 USD of cash) and fills at the next bar's open, which equals
 *   that close: 101 (k = 3) or 102 (k = 5). Symmetrically the exit fills at
 *   109 (k = 3) or 108 (k = 5). Commission and slippage are set to 0 by the
 *   search (overriding the script's declared 0.2 %), so each round trip earns
 *   1000/101 × 8 (k = 3) or 1000/102 × 6 (k = 5). The window holds ten
 *   bottoms (bars 2020 … 2200) whose trades all close inside it: 10 trades.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

// OWNER17:CMP-04 review MEDIUM-2: standard accounts raised to this machine's ceiling, read once at import.
// No test below loads anywhere near 300,000 candles, so only the Pine-ceiling check sees it.
process.env.SEARCH_USER_MAX_CANDLES_PER_SETTING = "1000000000";
process.env.SEARCH_USER_MAX_BARS_PER_SETTING = "1000000000";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_pine_optimizer`;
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

const MA_CROSS = `//@version=5
strategy("MA cross", overlay=true, initial_capital=10000, default_qty_type=strategy.cash, default_qty_value=1000, commission_type=strategy.commission.percent, commission_value=0.2)
fastLen = input.int(1, "Fast length", minval=1, maxval=50)
slowLen = input.int(3, "Slow length", minval=2, maxval=100)
src = input.source(close, "Source")
lineColor = input.color(color.blue, "Line colour")
mode = input.string("Both", "Mode", options=["Both", "Long"])
f = ta.sma(src, fastLen)
s = ta.sma(src, slowLen)
if ta.crossover(f, s)
    strategy.entry("L", strategy.long)
if ta.crossunder(f, s)
    strategy.close("L")
plot(f, color=lineColor)
`;
/** The same script after an edit that never trades: a search created before it must not see it. */
const EDITED = MA_CROSS.replace("if ta.crossover(f, s)", "if ta.crossover(f, s) and bar_index < 0");
const INDICATOR = '//@version=5\nindicator("Just a line")\nlen = input.int(14, "Length")\nplot(ta.sma(close, len))\n';
const PERCENT = MA_CROSS.replace("default_qty_type=strategy.cash, default_qty_value=1000",
  "default_qty_type=strategy.percent_of_equity, default_qty_value=10").replace('"MA cross"', '"MA cross pct"');

test("Pine strategy searches: preview, refusals, frozen source, numbers, ranking, isolation, cancel", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const Fastify = (await import("fastify")).default;
  const { optimizerRunRoutesFor } = await import("../src/api/routes/optimizerRuns");
  const { pineRoutesFor } = await import("../src/api/routes/pine");
  const worker = await import("../src/engine/worker");
  const { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } = await import("../src/market/officialSpotAdapters");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { forgetRememberedReads } = await import("../src/engine/marketSource");
  const { INTERVAL_MS } = await import("../src/types/market");
  type Candle = import("../src/types/market").Candle;
  after(() => closePool());
  await migrate();
  const account = async (name: string) => (await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const ALICE = await account("Alice");
  const BOB = await account("Bob");

  const H = INTERVAL_MS["1h"];
  const BASE = Date.UTC(2026, 5, 1);
  const closeAt = (i: number) => { const m = ((i % 20) + 20) % 20; return 100 + (m <= 10 ? m : 20 - m); };
  const registry = new ProviderRegistry();
  const definition = OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === "coinbase-spot")!;
  registry.register(createOfficialSpotAdapter(definition, {
    // PINEXS-01: ETH-USD is listed too, at BTC's closes + 1000 (an affine copy: same SMA crosses).
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 },
      { symbol: "ETH-USD", base: "ETH", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let ts = Math.max(BASE, Math.ceil(startMs / step) * step); ts <= endMs; ts += step) {
        const i = (ts - BASE) / H;
        const shift = providerSymbol === "ETH-USD" ? 1000 : 0;
        const close = closeAt(i) + shift;
        const open = i === 0 ? close : closeAt(i - 1) + shift;
        rows.push({ symbol: providerSymbol, interval, openTime: ts, closeTime: ts + step - 1,
          open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 10 });
      }
      return rows;
    },
    tickers: async () => [],
  }));
  t.after(() => forgetRememberedReads());

  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const id = req.headers["x-test-user"];
    req.user = typeof id === "string" ? { id, role: "user", sessionVersion: 1 } : null;
  });
  await app.register(optimizerRunRoutesFor(registry));
  await app.register(pineRoutesFor(registry));
  t.after(() => app.close());
  const send = (method: "POST" | "PATCH", url: string, payload: object, as: string) =>
    app.inject({ method, url, payload, headers: { "x-test-user": as } });
  const post = (url: string, payload: object, as: string) => send("POST", url, payload, as);
  const get = async (url: string, as: string) => (await app.inject({ method: "GET", url, headers: { "x-test-user": as } }));
  const drain = async () => {
    let n = 0;
    while (n < 50 && await worker.processNextBacktest(QUIET,
      (job, log, options) => worker.executeQueuedRow(job, log, { ...options, registry }), 25)) n += 1;
    return n;
  };
  const save = async (name: string, source: string, as: string) => {
    const res = await post("/api/pine", { name, source }, as);
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { id: string; revision: string };
  };
  const script = await save("MA cross", MA_CROSS, ALICE);
  const indicator = await save("Just a line", INDICATOR, ALICE);
  const percent = await save("MA cross pct", PERCENT, ALICE);
  const bobs = await save("Bob's cross", MA_CROSS, BOB);

  const window = { symbol: COINBASE, timeframe: "1h",
    startTime: new Date(BASE + 2015 * H).toISOString(), endTime: new Date(BASE + 2215 * H).toISOString() };
  const request = (over: Record<string, unknown> = {}) => ({
    pineScriptId: script.id, ...window,
    varied: [{ key: "fastLen", values: [1, 2] }, { key: "slowLen", values: [3, 5] }],
    budget: 10, objective: { metric: "netPct", minTrades: 0 }, commissionPct: 0, slippageTicks: 0, ...over,
  });

  await t.test("the preview counts the grid, names the inputs and states the commission the runs pay", async () => {
    const res = await post("/api/optimizer/runs/preview", request(), ALICE);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.total, 4);
    assert.equal(body.commissionPct, 0, "the search's own 0 %, over the script's declared 0.2 %");
    assert.equal(body.pine.labels.fastLen, "Fast length");
    assert.equal(body.pine.effective.initialCapital, 10000, "the script's initial_capital");
    assert.equal(body.pine.effective.qtyType, "cash");
    assert.equal(body.dataSource.venueLabel, "Coinbase");
    const declared = await post("/api/optimizer/runs/preview", request({ commissionPct: undefined }), ALICE);
    assert.equal(declared.json().commissionPct, 0.2, "no commission sent: the script's strategy() declaration");
  });

  await t.test("review MEDIUM-2: a Pine search is held to the Pine worker's own ceiling, not the native one", async () => {
    const { ceilingsFor, forPine, limitsFor, thisMachine } = await import("../src/optimizer/searchLimits");
    const tier = limitsFor("user");
    const ceilings = ceilingsFor(thisMachine());
    assert.equal(tier.candlesPerSetting, ceilings.candlesPerSetting, "the tier is raised to the native ceiling");
    const res = await post("/api/optimizer/runs/preview", request(), ALICE);
    assert.equal(res.statusCode, 200, res.body);
    const limits = res.json().limits;
    assert.equal(limits.candlesPerSetting, Math.min(tier.candlesPerSetting, ceilings.pineCandlesPerSetting));
    assert.equal(limits.barsPerSetting, Math.min(tier.barsPerSetting, ceilings.pineCandlesPerSetting));
    assert.deepEqual(limits, forPine(tier).limits);
    assert.equal(limits.combinations, tier.combinations);
  });

  await t.test("refusals: indicator, unknown input, out of range by name, non-optimizable types, options, sizing, another account's script", async () => {
    const refused = async (over: Record<string, unknown>, as = ALICE) => {
      const res = await post("/api/optimizer/runs/preview", request(over), as);
      return { code: res.statusCode, error: (res.json() as { error: string }).error };
    };
    let r = await refused({ pineScriptId: indicator.id, varied: [{ key: "len", values: [10, 20] }] });
    assert.equal(r.code, 400);
    assert.equal(r.error, "This script has no trading rules (strategy()) — add entries/exits first.");
    r = await refused({ varied: [{ key: "lookback", values: [1, 2] }] });
    assert.match(r.error, /^MA cross has no input called "lookback".* Its inputs: Fast length \(fastLen\), Slow length \(slowLen\), Mode \(mode\)\.$/);
    r = await refused({ varied: [{ key: "slowLen", values: [1, 3] }] });
    assert.equal(r.error, "Slow length (slowLen): 1 is below its minimum 2.");
    r = await refused({ varied: [{ key: "fastLen", values: [1, 51] }] });
    assert.equal(r.error, "Fast length (fastLen): 51 is above its maximum 50.");
    r = await refused({ varied: [{ key: "fastLen", values: [1.5] }] });
    assert.equal(r.error, "Fast length (fastLen) takes whole numbers; 1.5 is not one.");
    r = await refused({ varied: [{ key: "src", values: ["open", "close"] }] });
    assert.match(r.error, /^Source \(src\) is a source input, which a search cannot vary/);
    r = await refused({ varied: [{ key: "lineColor", values: ["#ff0000"] }] });
    assert.match(r.error, /^Line colour \(lineColor\) is a color input/);
    r = await refused({ varied: [{ key: "mode", values: ["Both", "Short"] }] });
    assert.equal(r.error, 'Mode (mode) has no option "Short". Its options: "Both", "Long".');
    r = await refused({ baseParams: { slowLen: 500 } });
    assert.equal(r.error, "Slow length (slowLen): 500 is above its maximum 100.");
    // PINEXS-01: percent-of-equity sizing is searchable (its windows are scaled, not shifted).
    const pctPreview = await post("/api/optimizer/runs/preview", request({ pineScriptId: percent.id }), ALICE);
    assert.equal(pctPreview.statusCode, 200, pctPreview.body);
    assert.equal(pctPreview.json().pine.effective.qtyType, "percent_of_equity", "the script's strategy() default_qty_type");
    assert.equal(pctPreview.json().pine.effective.qtyValue, 10);
    const cashOver = await post("/api/optimizer/runs/preview", request({ pineScriptId: percent.id, qtyCash: 500 }), ALICE);
    assert.equal(cashOver.statusCode, 200, cashOver.body);
    assert.equal(cashOver.json().pine.effective.qtyType, "cash", "a cash order size sent for the search wins");
    const pctSent = await post("/api/optimizer/runs/preview", request({ qtyPctEquity: 10 }), ALICE);
    assert.equal(pctSent.statusCode, 200, pctSent.body);
    assert.deepEqual([pctSent.json().pine.effective.qtyType, pctSent.json().pine.effective.qtyValue], ["percent_of_equity", 10]);
    // Review MED-2 / LOW-3: percent sizing with a cash fee cannot be scored per part; refused in words.
    const cashFee = await save("MA cross pct cash fee", PERCENT.replace("commission_type=strategy.commission.percent, commission_value=0.2",
      "commission_type=strategy.commission.cash_per_order, commission_value=1.5"), ALICE);
    r = await refused({ pineScriptId: cashFee.id, commissionPct: undefined });
    assert.match(r.error, /^MA cross pct cash fee sizes each order as a percentage of equity and pays a cash commission \(per order\)/);
    r = await refused({ qtyPctEquity: 10, qtyCash: 500 });
    assert.equal(r.error, "Choose one order size: cash or a percentage of equity, not both.");
    r = await refused({ qtyPctEquity: 150 });
    assert.match(r.error, /Order size as % of equity/);
    r = await refused({ pineScriptId: bobs.id });
    assert.deepEqual(r, { code: 404, error: "script not found" }, "another account's script is not found");
    r = await refused({ strategyKey: "ma_rr_v9" });
    assert.match(r.error, /not both/);
    const { rows } = await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests");
    assert.equal(rows[0]!.n, 0, "nothing was queued");
  });

  let runId = "";
  await t.test("a search freezes the script: an edit while it runs changes nothing", async () => {
    const created = await post("/api/optimizer/runs", request(), ALICE);
    assert.equal(created.statusCode, 201, created.body);
    runId = created.json().run.id;
    assert.equal(created.json().run.pine.revision, script.revision);
    assert.match(created.json().inputs.engine.fingerprint, /^pine:[0-9a-f]{64}$/);
    // Edit the saved script before any combination has run.
    const edit = await send("PATCH", `/api/pine/${script.id}`, { source: EDITED }, ALICE);
    assert.equal(edit.statusCode, 200, edit.body);
    assert.notEqual(edit.json().revision, script.revision);
    assert.equal(await drain(), 4);
    const { rows } = await query<{ status: string; error: string | null; pine_revision: string; strategy_id: number | null }>(
      "SELECT status, error, pine_revision::text, strategy_id FROM backtests WHERE optimization_run_id = $1", [runId]);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.equal(row.status, "done", row.error ?? "");
      assert.equal(row.pine_revision, script.revision);
      assert.equal(row.strategy_id, null);
    }
  });

  await t.test("each combination equals a direct run with the same inputs; two are checked by hand", async () => {
    const detail = (await get(`/api/optimizer/runs/${runId}`, ALICE)).json();
    const { rows } = await query<{ params: Record<string, number | string | boolean>; metrics: { totalTrades: number; netProfit: number; netProfitPct: number; maxDrawdownPct: number } }>(
      "SELECT params, metrics FROM backtests WHERE optimization_run_id = $1 ORDER BY optimization_ordinal", [runId]);
    for (const row of rows) {
      // The ORIGINAL source: the script now holds the edit.
      const direct = await post("/api/pine/run", { source: MA_CROSS, symbol: COINBASE, timeframe: "1h",
        startTime: detail.run.startTime, endTime: detail.run.endTime, params: row.params, commissionPct: 0, slippageTicks: 0 }, ALICE);
      assert.equal(direct.statusCode, 200, direct.body);
      const d = direct.json();
      assert.equal(d.ok, true, JSON.stringify(d.errors));
      assert.equal(row.metrics.totalTrades, d.metrics.totalTrades, JSON.stringify(row.params));
      assert.ok(Math.abs(row.metrics.netProfit - d.metrics.netProfit) < 1e-9, JSON.stringify(row.params));
      assert.ok(Math.abs(row.metrics.maxDrawdownPct - d.metrics.maxDrawdownPct) < 1e-9);
      assert.equal(d.strategySettings.commissionValue, 0);
    }
    const byParams = (fast: number, slow: number) => rows.find((r) => r.params.fastLen === fast && r.params.slowLen === slow)!;
    const k3 = byParams(1, 3).metrics;
    assert.equal(k3.totalTrades, 10);
    assert.ok(Math.abs(k3.netProfit - 10 * (1000 / 101) * 8) < 1e-6, `k=3 net ${k3.netProfit}`);
    assert.ok(Math.abs(k3.netProfitPct - (100 * 10 * (1000 / 101) * 8) / 10000) < 1e-6);
    const k5 = byParams(1, 5).metrics;
    assert.equal(k5.totalTrades, 10);
    assert.ok(Math.abs(k5.netProfit - 10 * (1000 / 102) * 6) < 1e-6, `k=5 net ${k5.netProfit}`);
    // The base inputs went in as the script's defaults; source/colour were left to the script.
    assert.equal(byParams(1, 3).params.mode, "Both");
    assert.equal("src" in byParams(1, 3).params, false);
  });

  await t.test("PINEXS-01: a search of a strategy that signals on another symbol (Coinbase ETH-USD) and trades BTC-USD", async () => {
    // Signals from ETH − 1000, which equals BTC's close bar for bar: the hand figures of the MA-cross search hold.
    const xsym = await save("MA cross on ETH", MA_CROSS.replace('src = input.source(close, "Source")',
      'src = request.security("ETHUSD", timeframe.period, close) - 1000'), ALICE);
    const unknown = await save("MA cross on Kraken", MA_CROSS.replace('src = input.source(close, "Source")',
      'src = request.security("KRAKEN:ETHUSD", "", close)'), ALICE);
    const refused = await post("/api/optimizer/runs/preview", request({ pineScriptId: unknown.id }), ALICE);
    assert.equal(refused.statusCode, 422, refused.body);
    assert.match(refused.json().error, /^MA cross on Kraken, line 5: request\.security asks for KRAKEN:ETHUSD, which is not a market this platform reads on Kraken/);
    const xRequest = request({ pineScriptId: xsym.id, varied: [{ key: "fastLen", values: [1] }, { key: "slowLen", values: [3, 5] }] });
    const preview = await post("/api/optimizer/runs/preview", xRequest, ALICE);
    assert.equal(preview.statusCode, 200, preview.body);
    const created = await post("/api/optimizer/runs", xRequest, ALICE);
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(await drain(), 2);
    const { rows } = await query<{ status: string; error: string | null; params: Record<string, number>;
      metrics: { totalTrades: number; netProfit: number } }>(
      "SELECT status, error, params, metrics FROM backtests WHERE optimization_run_id = $1", [created.json().run.id]);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.equal(row.status, "done", row.error ?? "");
    const k3 = rows.find((r) => r.params.slowLen === 3)!.metrics;
    assert.equal(k3.totalTrades, 10);
    assert.ok(Math.abs(k3.netProfit - 10 * (1000 / 101) * 8) < 1e-6, `k=3 net ${k3.netProfit}`);
    const k5 = rows.find((r) => r.params.slowLen === 5)!.metrics;
    assert.ok(Math.abs(k5.netProfit - 10 * (1000 / 102) * 6) < 1e-6, `k=5 net ${k5.netProfit}`);
  });

  await t.test("window drawdowns mark the bar low, as the headline figure does (review M1)", async () => {
    const { rows } = await query<{ params: Record<string, number>; metrics: { maxDrawdownPct: number };
      equity_curve: { equity: number; low?: number }[];
      segments: { available: boolean; inSample: { maxDrawdownPct: number }; outOfSample: { maxDrawdownPct: number } } }>(
      "SELECT params, metrics, equity_curve, segments FROM backtests WHERE optimization_run_id = $1", [runId]);
    for (const row of rows) {
      assert.equal(row.segments.available, true);
      assert.ok(row.equity_curve.every((p) => typeof p.low === "number" && p.low <= p.equity + 1e-9),
        "each equity point carries its value at the bar's low");
      // The fixture repeats every 20 bars, so each window holds the same worst drop as the
      // whole run. With close-only points the windows would understate it.
      assert.ok(row.metrics.maxDrawdownPct > 0, JSON.stringify(row.params));
      for (const w of [row.segments.inSample, row.segments.outOfSample]) {
        assert.ok(Math.abs(w.maxDrawdownPct - row.metrics.maxDrawdownPct) < 1e-9,
          `${JSON.stringify(row.params)}: window ${w.maxDrawdownPct} vs headline ${row.metrics.maxDrawdownPct}`);
      }
    }
  });

  await t.test("ranked on in-sample net, titles not keys, holdout for rank 1, one engine", async () => {
    const res = await get(`/api/optimizer/runs/${runId}`, ALICE);
    assert.equal(res.statusCode, 200);
    const d = res.json();
    assert.equal(d.run.status, "done");
    assert.equal(d.progress.done, 4);
    assert.equal(d.run.pine.labels.slowLen, "Slow length");
    assert.equal(d.run.pine.name, "MA cross");
    assert.equal(d.engine.consistent, true);
    assert.equal(d.dataset.consistent, true);
    const ranked = d.rows.filter((r: { rank: number | null }) => r.rank !== null);
    assert.equal(ranked.length, 4);
    for (let i = 1; i < ranked.length; i++) {
      assert.ok(ranked[i - 1].inSample.netPct >= ranked[i].inSample.netPct, "descending in-sample net");
      assert.equal(ranked[i].rank, i + 1);
    }
    assert.ok(d.holdout !== null && d.holdout.backtestId === ranked[0].backtestId);
    assert.deepEqual(Object.keys(ranked[0].settings).sort(), ["fastLen", "slowLen"]);
  });

  await t.test("another account cannot read or cancel the search", async () => {
    assert.equal((await get(`/api/optimizer/runs/${runId}`, BOB)).statusCode, 404);
    assert.equal((await post(`/api/optimizer/runs/${runId}/cancel`, {}, BOB)).statusCode, 404);
  });

  await t.test("a percent-of-equity script searches: compounding by hand, windows scaled to the capital (PINEXS-01)", async () => {
    const created = await post("/api/optimizer/runs", request({ pineScriptId: percent.id, varied: [{ key: "slowLen", values: [3, 5] }] }), ALICE);
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().run.id;
    assert.equal(await drain(), 2);
    const { rows } = await query<{ status: string; error: string | null; params: Record<string, number>;
      metrics: { totalTrades: number; netProfit: number };
      segments: { available: boolean; rebase?: string; reason?: string;
        inSample: { netProfit: number; totalTrades: number }; outOfSample: { netProfit: number }; holdout: { netProfit: number } };
      execution_truth: { sizing: { mode: string; value: number } } | null }>(
      "SELECT status, error, params, metrics, segments, execution_truth FROM backtests WHERE optimization_run_id = $1", [id]);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, "done", row.error ?? "");
      assert.equal(row.segments.available, true, row.segments.reason);
      assert.equal(row.segments.rebase, "proportional");
      if (row.execution_truth) assert.deepEqual(row.execution_truth.sizing, { mode: "percent_of_equity", value: 10 });
      // Each combination equals a direct run of the same script.
      const direct = await post("/api/pine/run", { source: PERCENT, symbol: COINBASE, timeframe: "1h",
        startTime: window.startTime, endTime: window.endTime, params: row.params, commissionPct: 0, slippageTicks: 0 }, ALICE);
      const d = direct.json();
      assert.equal(d.ok, true, JSON.stringify(d.errors));
      assert.equal(row.metrics.totalTrades, d.metrics.totalTrades);
      assert.ok(Math.abs(row.metrics.netProfit - d.metrics.netProfit) < 1e-9);
    }
    // By hand: 10 % of equity at each entry; k = 3 buys at 101 and sells at 109, ten times.
    const k3 = rows.find((r) => r.params.slowLen === 3)!;
    assert.equal(k3.metrics.totalTrades, 10);
    assert.ok(Math.abs(k3.metrics.netProfit - 10000 * ((1 + 0.1 * 8 / 101) ** 10 - 1)) < 1e-6, `k=3 net ${k3.metrics.netProfit}`);
    const k5 = rows.find((r) => r.params.slowLen === 5)!;
    assert.ok(Math.abs(k5.metrics.netProfit - 10000 * ((1 + 0.1 * 6 / 102) ** 10 - 1)) < 1e-6, `k=5 net ${k5.metrics.netProfit}`);
    // The in-sample window opens flat with the capital, so its n trades compound from 10 000.
    const is = k3.segments.inSample;
    assert.ok(is.totalTrades > 0 && is.totalTrades < 10);
    assert.ok(Math.abs(is.netProfit - 10000 * ((1 + 0.1 * 8 / 101) ** is.totalTrades - 1)) < 1e-6, `in-sample net ${is.netProfit}`);
    const detail = (await get(`/api/optimizer/runs/${id}`, ALICE)).json();
    assert.equal(detail.run.status, "done");
    assert.ok(detail.rows.every((r: { rank: number | null }) => r.rank !== null), "both settings are ranked");
  });

  await t.test("a cancel ends every queued combination; nothing runs after it", async () => {
    const created = await post("/api/optimizer/runs", request({ varied: [{ key: "slowLen", values: [3, 4, 5] }] }), ALICE);
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().run.id;
    const cancel = await post(`/api/optimizer/runs/${id}/cancel`, {}, ALICE);
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().progress.cancelled, 3);
    assert.equal(await drain(), 0);
  });

  await t.test("deleting the script keeps the search and its frozen source", async () => {
    const del = await app.inject({ method: "DELETE", url: `/api/pine/${script.id}`, headers: { "x-test-user": ALICE } });
    assert.equal(del.statusCode, 204);
    const d = (await get(`/api/optimizer/runs/${runId}`, ALICE)).json();
    assert.equal(d.run.pine.scriptId, null);
    assert.equal(d.rows.length, 4);
  });
});

test("the Pine run route: the user's commission wins over strategy(), the script's over the venue default", async (t) => {
  const { pineRoutesFor } = await import("../src/api/routes/pine");
  const Fastify = (await import("fastify")).default;
  const { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } = await import("../src/market/officialSpotAdapters");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { forgetRememberedReads } = await import("../src/engine/marketSource");
  const { INTERVAL_MS } = await import("../src/types/market");
  const { pool } = await import("../src/db/pool");
  type Candle = import("../src/types/market").Candle;
  t.mock.method(pool, "query", async () => { throw new Error("no database in this test"); });
  const H = INTERVAL_MS["1h"];
  const BASE = Date.UTC(2026, 5, 1);
  const registry = new ProviderRegistry();
  /** Set to drop two hours from the venue's answer (review L4). */
  let gapAt: number | null = null;
  registry.register(createOfficialSpotAdapter(OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === "coinbase-spot")!, {
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let ts = Math.max(BASE, Math.ceil(startMs / step) * step); ts <= endMs; ts += step) {
        if (gapAt !== null && (ts === gapAt || ts === gapAt + H)) continue;
        const close = 100 + 10 * Math.sin((ts - BASE) / H / 7);
        rows.push({ symbol: providerSymbol, interval, openTime: ts, closeTime: ts + step - 1,
          open: close, high: close + 1, low: close - 1, close, volume: 1 });
      }
      return rows;
    },
    tickers: async () => [],
  }));
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  await app.register(pineRoutesFor(registry));
  t.after(async () => { await app.close(); forgetRememberedReads(); t.mock.restoreAll(); });
  const run = async (extra: object) => {
    const res = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: MA_CROSS, symbol: COINBASE,
      timeframe: "1h", startTime: new Date(BASE + 1600 * H).toISOString(), endTime: new Date(BASE + 1800 * H).toISOString(), ...extra } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { ok: boolean; strategySettings: Record<string, unknown>; market: { fee: Record<string, unknown> } };
  };
  const declared = await run({});
  assert.equal(declared.ok, true);
  assert.equal(declared.strategySettings.commissionValue, 0.2, "script commission_value=0.2, nothing sent ⇒ 0.2 %");
  assert.equal(declared.market.fee.appliedPct, 0.2);
  assert.equal(declared.market.fee.basis, "script_declared");
  assert.equal(declared.strategySettings.initialCapital, 10000);
  const sent = await run({ commissionPct: 0.05, initialCapital: 5000, qtyCash: 250 });
  assert.equal(sent.strategySettings.commissionValue, 0.05, "commissionPct 0.05 sent ⇒ 0.05 %");
  assert.equal(sent.market.fee.appliedPct, 0.05);
  assert.equal(sent.market.fee.basis, "stated_by_request");
  assert.equal(sent.strategySettings.initialCapital, 5000);
  assert.equal(sent.strategySettings.qtyValue, 250);

  // A hole in a crypto venue's candles is refused in the reader's words, as the canonical refusals are (review L4).
  // (Hours not read yet: the registry keeps the candles it has read.)
  forgetRememberedReads();
  gapAt = BASE + 2700 * H;
  const gapped = await app.inject({ method: "POST", url: "/api/pine/run", payload: { source: MA_CROSS, symbol: COINBASE,
    timeframe: "1h", startTime: new Date(BASE + 2600 * H).toISOString(), endTime: new Date(BASE + 2800 * H).toISOString() } });
  assert.equal(gapped.statusCode, 422, gapped.body);
  assert.deepEqual(gapped.json(), { code: "pine_strategy_market", error: "Coinbase BTC-USD 1h: 2 bars are missing in this period "
    + "(the first gap is between 2026-09-21 11:00 UTC and 2026-09-21 14:00 UTC), because Coinbase published no candle then. "
    + "The engine does not fill missing bars. Choose another timeframe or date range." });
});

test("a busy Pine pool is a wait, not a failure; a cancel while waiting stops it", async () => {
  const { whenPineWorkerFree } = await import("../src/pine/searchCombination");
  const { PineBusyError } = await import("../src/pine/runInWorker");
  let calls = 0;
  const waits: string[] = [];
  const value = await whenPineWorkerFree(async () => {
    calls += 1;
    if (calls < 3) throw new PineBusyError();
    return "ran";
  }, (msg) => waits.push(msg), { sleep: async () => {} });
  assert.equal(value, "ran");
  assert.equal(calls, 3);
  // Logged when the wait starts and when it ends, not on every retry (review L5).
  assert.deepEqual(waits, ["waiting for a free Pine worker", "a Pine worker is free; running"]);

  // A long wait says so once a minute: 150 retries a second apart log at 0 s, 60 s and 120 s, then the end.
  let clock = 0;
  let busy = 0;
  const long: string[] = [];
  await whenPineWorkerFree(async () => { busy += 1; if (busy <= 150) throw new PineBusyError(); return "ran"; },
    (msg) => long.push(msg), { sleep: async (ms) => { clock += ms; }, now: () => clock });
  assert.deepEqual(long, ["waiting for a free Pine worker", "still waiting for a free Pine worker (1 min)",
    "still waiting for a free Pine worker (2 min)", "a Pine worker is free; running"]);

  // A cancel seen by the worker's heartbeat (its aborted signal) ends the wait without another log line.
  const cancel = new AbortController();
  let tries = 0;
  const quiet: string[] = [];
  await assert.rejects(whenPineWorkerFree(async () => { tries += 1; if (tries === 3) cancel.abort(); throw new PineBusyError(); },
    (msg) => quiet.push(msg), { sleep: async () => {}, signal: cancel.signal }), /Cancelled while waiting/);
  assert.equal(tries, 3);
  assert.deepEqual(quiet, ["waiting for a free Pine worker"]);

  // The worker's log throws once a cancel has been seen; the wait ends there.
  await assert.rejects(whenPineWorkerFree(async () => { throw new PineBusyError(); },
    () => { throw new Error("Cancelled while it was running. Nothing was saved."); }, { sleep: async () => {} }), /Cancelled/);
  // Any other failure is not retried.
  let other = 0;
  await assert.rejects(whenPineWorkerFree(async () => { other += 1; throw new Error("boom"); }, () => {}), /boom/);
  assert.equal(other, 1);
  // A pool that never frees up is given up on, in words.
  await assert.rejects(whenPineWorkerFree(async () => { throw new PineBusyError(); }, () => {},
    { sleep: async () => {}, limitMs: -1 }), /stayed busy/);
});

test("the Pine run defaults repeat the route's own defaults", async () => {
  const route = await import("../src/api/routes/backtests");
  const run = await import("../src/pine/strategyRun");
  assert.equal(run.DEFAULT_PINE_INITIAL_CAPITAL, route.DEFAULT_INITIAL_CAPITAL);
  assert.equal(run.DEFAULT_PINE_SLIPPAGE_TICKS, route.DEFAULT_SLIPPAGE_TICKS);
});
