/**
 * R26 (verify 2b, "RSI late start"): a Pine INDICATOR runs from the pane's
 * first loaded bar; a Pine STRATEGY keeps the workspace's backtest window.
 *
 * Before, every Pine study ran from the fixed 2025-11-01, so a Pine RSI on a
 * daily chart whose bars reach back to 2018 drew nothing before 2025-11-01.
 * Also measured: runs and requested bars on a 10 000-bar 15m chart.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { advance, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { CANONICAL } from "./harness/market";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";
import { indicatorStorageKey } from "@/lib/indicators";
import type { Resolution } from "@/lib/resolution";

const DAY = 86_400_000;
const RSI = '//@version=5\nindicator("My RSI")\nplot(ta.rsi(close, 14))';
const STRAT = '//@version=5\nstrategy("My Cross", overlay=true)\nif ta.crossover(close, ta.sma(close, 20))\n    strategy.entry("L", strategy.long)';
type RunBody = { source: string; startTime?: string; endTime?: string; timeframe: string };
let runs: RunBody[] = [];

function setup(interval: Resolution, studies: { key: string; name: string; source: string }[]) {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(
    createWorkspace({ symbol: CANONICAL.SOLUSDT!, interval })));
  window.localStorage.setItem(indicatorStorageKey("p1"), JSON.stringify(
    studies.map((s) => ({ ...s, scriptId: null, params: {}, visible: true }))));
}

beforeEach(() => {
  resetBrowser();
  runs = [];
  server.routes.set("POST /api/pine/run", (body) => {
    const run = body as RunBody;
    runs.push(run);
    const strategy = run.source.includes("strategy(");
    return { ok: true, errors: [],
      meta: { kind: strategy ? "strategy" : "indicator", title: strategy ? "My Cross" : "My RSI", shortTitle: "",
        overlay: strategy, format: "price", precision: 2, inputs: [], warnings: [] },
      times: [Math.floor(Date.now() / 1000)],
      plots: [{ id: "p0", title: "RSI", color: "#4f8cff", width: 1, style: "line", data: [50], renderable: true }] };
  });
});
after(closeBrowser);

test("daily chart back to 2018: the Pine indicator starts at the first loaded bar, the strategy keeps its window", async () => {
  const series = compactSeries(3000, { intervalMs: DAY });
  server.setCandles("SOLUSDT", "1d", series);
  setup("1d", [{ key: "rsi", name: "My RSI", source: RSI }, { key: "st", name: "My Cross", source: STRAT }]);
  await mountChart();
  await settle(8);
  await advance(1_500);
  const firstBar = series[0]![0];
  const indicatorRuns = runs.filter((r) => !r.source.includes("strategy("));
  const strategyRuns = runs.filter((r) => r.source.includes("strategy("));
  assert.ok(indicatorRuns.length > 0 && strategyRuns.length > 0, `both studies ran: ${runs.length}`);
  const start = Date.parse(indicatorRuns.at(-1)!.startTime!);
  assert.ok(start <= firstBar,
    `the indicator must start at or before the first loaded bar ${new Date(firstBar).toISOString()}, started ${indicatorRuns.at(-1)!.startTime}`);
  assert.equal(strategyRuns.at(-1)!.startTime, "2025-11-01T00:00:00.000Z", "a strategy keeps the backtest window");
  assert.equal(indicatorRuns.length, 1, `one indicator run, not one per load step: ${indicatorRuns.length}`);
});

test("10 000-bar 15m chart: one indicator run over the loaded window (measured)", async () => {
  server.setCandles("SOLUSDT", "15m", compactSeries(10_000));
  setup("15m", [{ key: "rsi", name: "My RSI", source: RSI }]);
  const started = Date.now();
  await mountChart();
  await settle(8);
  await advance(1_500);
  const step = 15 * 60_000;
  const spans = runs.map((r) => Math.round((Date.parse(r.endTime!) - Date.parse(r.startTime!)) / step));
  console.log(`PINEWIN 15m 10k: ${runs.length} run(s), requested bars ${JSON.stringify(spans)}, ${Date.now() - started} ms to settle`);
  assert.equal(runs.length, 1, `exactly one run: ${runs.length}`);
});
