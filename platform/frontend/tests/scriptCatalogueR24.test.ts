/**
 * R24 E/F — the Indicators dialog's filing of the Pine library, and a Pine
 * strategy run re-shaped for the shared report.
 *
 * The owner saw an empty BUILT-IN → Strategies tab on an installation with
 * thirteen built-in Pine strategies: `/api/pine` returns them with
 * `owned: false`, and the dialog filed every script under "My scripts".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeTwinOf, partitionScripts, scriptMatches } from "@/lib/scriptCatalogue";
import { NATIVE_STUDIES } from "@/lib/native/catalog";
import { isChartPineRun, pineRunAsBacktest } from "@/lib/pineTesterRun";
import type { PineRunResult, PineScript } from "@/lib/api";

const script = (name: string, kind: "indicator" | "strategy", owned: boolean, id = name): PineScript => ({
  id, name, kind, owned, source: "", createdAt: "", updatedAt: "",
});

test("built-in strategies are BUILT-IN; My scripts holds the account's own scripts only", () => {
  const c = partitionScripts([
    script("MACD Crossover Strategy", "strategy", false),
    script("EMA Crossover Strategy", "strategy", false),
    script("UT Bot Alerts", "indicator", false),
    script("My MA cross", "strategy", true),
    script("My oscillator", "indicator", true),
  ], NATIVE_STUDIES);
  assert.deepEqual(c.builtinStrategies.map((s) => s.name), ["EMA Crossover Strategy", "MACD Crossover Strategy"]);
  assert.deepEqual(c.builtinIndicators.map((s) => s.name), ["UT Bot Alerts"]);
  assert.deepEqual(c.own.map((s) => s.name), ["My MA cross", "My oscillator"]);
});

test("a built-in Pine indicator named exactly as a native study (or its alias) is not listed twice", () => {
  for (const name of ["Bollinger Bands", "Relative Strength Index", "Moving Average Convergence Divergence", "Supertrend", "Pivot Points Standard"]) {
    assert.ok(nativeTwinOf(name, NATIVE_STUDIES), `${name} has a native twin`);
  }
  const c = partitionScripts([
    script("Bollinger Bands", "indicator", false),
    script("Moving Average Convergence Divergence", "indicator", false),
    script("Bollinger Band Width Percentile (BBWP)", "indicator", false),
    // An account's own script is never hidden, whatever its name.
    script("Bollinger Bands", "indicator", true, "mine"),
  ], NATIVE_STUDIES);
  assert.deepEqual(c.nativeTwins.map((s) => s.name), ["Bollinger Bands", "Moving Average Convergence Divergence"]);
  assert.deepEqual(c.builtinIndicators.map((s) => s.name), ["Bollinger Band Width Percentile (BBWP)"]);
  assert.deepEqual(c.own.map((s) => s.id), ["mine"]);
});

test("script search matches a substring or every word", () => {
  assert.ok(scriptMatches("EMA Crossover Strategy", "crossover"));
  assert.ok(scriptMatches("EMA Crossover Strategy", "ema strat"));
  assert.ok(!scriptMatches("EMA Crossover Strategy", "rsi"));
  assert.ok(scriptMatches("Anything", "  "));
});

test("a Pine strategy run is re-shaped, not recomputed: every figure is the engine's", () => {
  const metrics = { netProfit: -12.5, netProfitPct: -1.25, grossProfit: 10, grossLoss: 22.5, profitFactor: 0.44, totalTrades: 3,
    winningTrades: 1, losingTrades: 2, winRatePct: 33.3, maxDrawdownPct: 2.1, avgTradePct: -0.4, avgBarsInTrade: 5, commissionPaid: 1.2 };
  const result = {
    ok: true, errors: [], meta: {} as never, metrics,
    equityCurve: [{ t: 1, equity: 1000, drawdownPct: 0 }, { t: 2, equity: 987.5, drawdownPct: 1.25 }],
    trades: [],
    strategySettings: { initialCapital: 1000, qtyType: "percent_of_equity", qtyValue: 100, commissionType: "percent",
      commissionValue: 0.6, slippageTicks: 2, processOrdersOnClose: false },
    market: { accountCurrency: "USD", venueLabel: "Coinbase", providerLabel: "Coinbase Exchange" },
  } as unknown as PineRunResult;
  const bt = pineRunAsBacktest(result, { scriptId: "s1", scriptName: "MACD Crossover Strategy", symbol: "X", timeframe: "1h",
    startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-02-01T00:00:00.000Z", at: 5 })!;
  assert.equal(bt.metrics, metrics, "the engine's metrics object, untouched");
  assert.equal(bt.equityCurve, result.equityCurve, "the engine's curve, untouched");
  assert.equal(bt.initialCapital, 1000);
  assert.equal(bt.commissionPct, 0.6);
  assert.equal(bt.slippageTicks, 2);
  assert.equal(bt.strategyId, null, "no catalog strategy: the report names it by its script");
  assert.equal((bt.resultProvenance as { pine: { name: string } }).pine.name, "MACD Crossover Strategy");
  assert.ok(isChartPineRun(bt), "marked as a chart run: no Research link is offered for it");
  assert.equal(pineRunAsBacktest({ ...result, ok: false } as PineRunResult, { scriptId: "s1", scriptName: "x", symbol: "X",
    timeframe: "1h", startTime: "", endTime: "", at: 1 }), null, "a failed compile is not a result");
  assert.equal(pineRunAsBacktest({ ...result, metrics: undefined } as PineRunResult, { scriptId: "s1", scriptName: "x", symbol: "X",
    timeframe: "1h", startTime: "", endTime: "", at: 1 }), null, "an indicator is not a strategy result");
});
