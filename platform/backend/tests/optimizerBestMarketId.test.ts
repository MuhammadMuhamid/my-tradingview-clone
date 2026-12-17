/**
 * RESFIN-01: `/api/optimizer/best/:symbol` serves a Research tree's result for
 * an exact Platform market id (RESPY-01 trees name those files by the id), and
 * a Binance ticker exactly as before. Anything else — a path, a near-miss id —
 * is refused before it reaches the filesystem.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { optimizerResultKey, optimizerRoutes } from "../src/api/routes/optimizer";
import { resetRegistryCache } from "../src/optimizer/registry";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const OANDA = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

test("result keys: Binance tickers upper-cased, exact market ids kept, anything else refused", () => {
  assert.equal(optimizerResultKey("btcusdt"), "BTCUSDT");
  for (const id of [COINBASE, OANDA, AAPL, "instrument:v1:KRAKEN:spot:ETH:USD:USD:spot"]) {
    assert.equal(optimizerResultKey(id), id);
  }
  for (const bad of [
    "../BTCUSDT", "BTC/USDT", "instrument:v1:coinbase:spot:BTC:USD:USD:spot", "instrument:v1:COINBASE:spot:BTC:USD",
    "instrument:v1:COINBASE:spot:BTC:USD:USD:spot/../../x", "INSTRUMENT:V1:COINBASE:SPOT:BTC:USD:USD:SPOT",
    "instrument:v1:COINBASE:spot:BTC:USD:USD:sp ot", "",
  ]) assert.equal(optimizerResultKey(bad), null, bad);
});

test("the best route reads a market id's result, and a Binance ticker's as before", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "optbest-"));
  const dir = path.join(root, "alpha1h");
  fs.mkdirSync(path.join(dir, "best"), { recursive: true });
  fs.mkdirSync(path.join(dir, "results"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tree.json"), JSON.stringify({
    id: "alpha1h", strategy: "ma_rr_v9", timeframe: "1h", system: "one-year", kind: "search", status: "current", label: "Alpha 1h",
  }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    timeframe: "1h", initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, range: { start: "2025-01-01T00:00:00Z", end: "2025-12-31T00:00:00Z" },
  }));
  fs.writeFileSync(path.join(dir, "base_params.json"), JSON.stringify({ qty_cash: 500 }));
  const rec = (symbol: string, score: number) => ({ ts: "2026-12-16T10:00:00+00:00", symbol, genome: [score], params: { rrRatio: score }, metrics: { net_pct: score, trades: 40 }, score });
  fs.writeFileSync(path.join(dir, "best", `${COINBASE}.json`), JSON.stringify(rec(COINBASE, 7)));
  fs.writeFileSync(path.join(dir, "results", `${COINBASE}.jsonl`), [rec(COINBASE, 7), rec(COINBASE, 3)].map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "best", "BTCUSDT.json"), JSON.stringify(rec("BTCUSDT", 5)));

  const prev = process.env.OPTIMIZER_ROOT;
  process.env.OPTIMIZER_ROOT = root;
  resetRegistryCache();
  const app = Fastify();
  await app.register(optimizerRoutes);
  t.after(async () => {
    await app.close();
    if (prev === undefined) delete process.env.OPTIMIZER_ROOT; else process.env.OPTIMIZER_ROOT = prev;
    resetRegistryCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const get = (sym: string, q = "tree=alpha1h") => app.inject({ method: "GET", url: `/api/optimizer/best/${encodeURIComponent(sym)}?${q}` });

  const best = await get(COINBASE);
  assert.equal(best.statusCode, 200, best.body);
  assert.equal(best.json().symbol, COINBASE);
  assert.equal(best.json().score, 7);
  assert.deepEqual(best.json().params, { qty_cash: 500, rrRatio: 7 }, "base statics merged under the tunables, as for a ticker");
  assert.equal(best.json().properties.commissionPct, 0.6, "the tree's own recorded cost model, not a Binance default");

  const raw = await app.inject({ method: "GET", url: `/api/optimizer/best/${COINBASE}?tree=alpha1h` });
  assert.equal(raw.statusCode, 200, "an unencoded id routes too");

  const ranked = await get(COINBASE, "tree=alpha1h&rank=2");
  assert.equal(ranked.statusCode, 200, ranked.body);
  assert.equal(ranked.json().score, 3);

  const missing = await get(OANDA);
  assert.equal(missing.statusCode, 404);
  assert.match(missing.json().error, /no optimizer result yet for instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash in alpha1h/);

  const ticker = await get("btcusdt");
  assert.equal(ticker.statusCode, 200, ticker.body);
  assert.equal(ticker.json().symbol, "BTCUSDT");
  assert.equal(ticker.json().score, 5);

  for (const bad of ["..%2F..%2Fetc", "instrument:v1:COINBASE:spot:BTC:USD:USD:spot%2F..", "instrument:v1:coinbase:spot:x:y:z:w"]) {
    const r = await app.inject({ method: "GET", url: `/api/optimizer/best/${bad}?tree=alpha1h` });
    assert.ok(r.statusCode === 400 || r.statusCode === 404, `${bad}: ${r.statusCode}`);
    assert.doesNotMatch(r.body, /rrRatio/);
  }
});
