/**
 * OWNER17:CMP-06 — a run on one of the account's computers gives exactly the
 * result the server would have computed itself.
 *
 * The device path is: `prepareNativeRun` (server) → `encodeNativeInput` →
 * HTTP → `decodeNativeInput` → `runNativeInWorker` (computer) → `encodeWire`
 * → HTTP → `decodeWire` → `nativeResultProblem` → `assembleNativeOutput`
 * (server). Compared with `deepStrictEqual` (every number by Object.is)
 * against `executeBacktest` on this server, for every strategy.
 *
 * DATA: SYNTHETIC FIXTURE bars only (the CMP-02 recorded-fixture approach),
 * through the real Coinbase adapter with a fixture transport; never a network read.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { assembleNativeOutput, executeBacktest, prepareNativeRun } from "../src/engine/backtester";
import { MODULES, simulateNative, type NativeSimulationResult } from "../src/engine/nativeRun";
import { runNativeInWorker } from "../src/pine/runInWorker";
import { decodeNativeInput, decodeWire, encodeNativeInput, encodeWire, WireError } from "../src/compute/wire";
import { nativeResultProblem } from "../src/compute/deviceJobs";
import { BASE, H, synthetic, syntheticInput } from "./support/nativeSynthetic";
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS, type OfficialSpotDependencies } from "../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../src/market/registry";
import { pool } from "../src/db/pool";
import type { BacktestRow } from "../src/types/backtest";
import { INTERVAL_MS, type Candle } from "../src/types/market";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const coinbase = OFFICIAL_SPOT_DEFINITIONS.find((item) => item.id === "coinbase-spot")!;

function fixtureRegistry(): ProviderRegistry {
  const deps: OfficialSpotDependencies = {
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let t = Math.max(BASE, Math.ceil(startMs / step) * step); t <= endMs; t += step) rows.push(synthetic(providerSymbol, interval, t));
      return rows;
    },
    tickers: async () => [],
  };
  const registry = new ProviderRegistry();
  registry.register(createOfficialSpotAdapter(coinbase, deps));
  return registry;
}

function strategyOnlyDatabase(t: TestContext, key: string): void {
  t.mock.method(pool, "query", async (sql: string) => {
    if (/FROM strategies WHERE id/.test(sql)) return { rows: [{ id: 7, key, name: key, description: null, pine_source: null }] };
    throw new Error(`unexpected database read: ${sql.slice(0, 60)}`);
  });
  t.after(() => t.mock.restoreAll());
}

const row = (params: Record<string, unknown>): BacktestRow => ({
  id: "00000000-0000-4000-8000-000000000006", strategyId: 7, configId: null, symbol: COINBASE, timeframe: "1h",
  startTime: new Date(BASE + 3000 * H).toISOString(), endTime: new Date(BASE + 3400 * H).toISOString(),
  params, initialCapital: 1000, commissionPct: 0.6, slippageTicks: 2, holdoutFraction: 0.2,
  status: "running", error: null, metrics: null, equityCurve: null, engineFingerprint: null,
  resultProvenance: null, segments: null, optimizationRunId: null,
}) as BacktestRow;

test("the wire keeps what JSON loses: NaN, ±Infinity, -0, present-but-undefined keys, Float64 columns", () => {
  const value = { a: NaN, b: Infinity, c: -Infinity, d: -0, e: undefined, f: [1, undefined, -0, null],
    g: new Float64Array([1.1, -0, NaN, Number.MIN_VALUE, Number.MAX_VALUE]), h: { "$w": "num-like-but-plain" } };
  // A plain object whose own key is the tag name but not a tag shape is refused, not silently revived.
  assert.throws(() => decodeWire(encodeWire(value)), WireError);
  delete (value as { h?: unknown }).h;
  assert.deepStrictEqual(decodeWire(encodeWire(value)), value);
  assert.ok(Object.prototype.hasOwnProperty.call(decodeWire(encodeWire(value)), "e"), "the key stays present");
});

test("the wire refuses prototype keys, unknown tags, partial columns and non-JSON", () => {
  assert.throws(() => decodeWire('{"__proto__":{"polluted":1}}'), /forbidden key/);
  assert.throws(() => decodeWire('{"a":{"constructor":1}}'), /forbidden key/);
  assert.throws(() => decodeWire('{"a":{"$w":"eval","v":"1"}}'), WireError);
  assert.throws(() => decodeWire('{"a":{"$w":"f64","b64":"AAAA"}}'), /partial/);
  assert.throws(() => decodeWire('{"a":{"$w":"f64","b64":"!!"}}'), WireError);
  assert.throws(() => decodeWire("not json"), /not JSON/);
  assert.equal(({} as { polluted?: number }).polluted, undefined);
});

const traded: string[] = [];
for (const key of Object.keys(MODULES).sort()) {
  test(`SYNTHETIC FIXTURE parity: ${key} — the computer's result is bit-identical to this server's`, async (t) => {
    strategyOnlyDatabase(t, key);
    const options = { registry: fixtureRegistry(), nowMs: BASE + 3500 * H };
    const r = row({ qty_cash: 100, btcEnable: false });
    const settle = (p: Promise<unknown>) => p.then((value) => ({ value }), (e: Error) => ({ error: e.message }));
    const here = await settle(executeBacktest(r, () => {}, options));
    const device = await settle((async () => {
      const { input, envelope } = await prepareNativeRun(r, () => {}, options);
      // As the row keeps it: wire JSON in a jsonb column, read back and revived.
      const stored = decodeWire(JSON.stringify(JSON.parse(encodeWire(envelope)))) as typeof envelope;
      const onComputer = await runNativeInWorker(decodeNativeInput(encodeNativeInput(input)));
      const received = decodeWire(encodeWire(onComputer)) as NativeSimulationResult;
      assert.equal(nativeResultProblem(received), null);
      return assembleNativeOutput(stored, received);
    })());
    assert.deepStrictEqual(device, here);
    if ("value" in here && (here.value as { metrics: { totalTrades: number } }).metrics.totalTrades > 0) traded.push(key);
  });
}

test("the parity runs above compared real trades, not empty results", () => {
  assert.ok(traded.length >= 3, `strategies that traded: ${traded.join(", ")}`);
});

test("SYNTHETIC FIXTURE: a spread, whole units, a session holdout and a 1m magnifier cross the wire unchanged", async () => {
  const input = syntheticInput("srtrend_v10", "1h", 3000, { qty_cash: 500, btcEnable: false });
  const chart = input.feeds.find((f) => f.interval === "1h")!;
  input.halfSpread = { times: [...chart.time], values: chart.time.map((_, i) => 0.01 + (i % 7) * 0.003) };
  input.entryQtyStep = 1;
  input.entryUnit = "share";
  input.minHoldoutBars = 50;
  input.magnifierInterval = input.feeds.some((f) => f.interval === "1m") ? "1m" : null;
  const crossed = decodeNativeInput(encodeNativeInput(input));
  assert.deepStrictEqual(crossed, input);
  const here = simulateNative(input);
  const there = decodeWire(encodeWire(await runNativeInWorker(crossed)));
  assert.deepStrictEqual(there, here);
  assert.ok(here.metrics.totalTrades > 0 && here.spreadPaid > 0);
});

test("a malformed result is named, not stored", () => {
  const good = simulateNative(syntheticInput("ma_rr_v9", "1h", 400, { btcEnable: false }));
  assert.equal(nativeResultProblem(good), null);
  assert.equal(nativeResultProblem(null), "not a result");
  assert.equal(nativeResultProblem({ ...good, metrics: {} }), "no metrics");
  assert.equal(nativeResultProblem({ ...good, trades: [{ tradeNo: "1" }] }), "malformed trades");
  assert.equal(nativeResultProblem({ ...good, equityCurve: [{ t: "x" }] }), "a malformed equity curve");
  assert.equal(nativeResultProblem({ ...good, logs: [1] }), "a malformed log");
  assert.equal(nativeResultProblem({ ...good, executionTruth: null }), "no execution record");
});

test("R26 review F4(d): nodeProvenance records the computer's Node major beside the site's, never refusing", async () => {
  const { nodeProvenance } = await import("../src/compute/deviceJobs");
  const site = process.versions.node.split(".")[0]!;
  assert.deepEqual(nodeProvenance(site), { computer: site, site, same: true });
  assert.deepEqual(nodeProvenance("7"), { computer: "7", site, same: site === "7" });
  assert.deepEqual(nodeProvenance("v26; rm -rf"), { computer: null, site, same: null }, "only 1–3 digits are recorded");
  assert.deepEqual(nodeProvenance(undefined), { computer: null, site, same: null });
});
