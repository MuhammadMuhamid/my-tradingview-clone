/**
 * OWNER17 CH-01: a stock/ETF pane's price series — raw or adjusted — is a
 * pane setting saved with the layout, part of every read of the pane's bars,
 * and named on every result that reads it. Crypto and FX are untouched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../lib/api";
import { historyKey } from "../lib/candleHistory";
import {
  equitySeriesLabel, NEW_PANE_EQUITY_ADJUSTMENT, paneEquityAdjustment, requestAdjustment, strategySeriesNote,
} from "../lib/equityAdjustment";
import { loadCandleWindow } from "../lib/useCandleHistory";
import { createPane, createWorkspace, parseWorkspace, setPaneEquityAdjustment, setPaneCount } from "../lib/workspace";
import { pineMarketNotes, runSettings } from "../lib/backtestFigures";
import { profileRefinementPlan } from "../lib/useVolumeProfileRefinement";
import type { Backtest } from "../lib/types";
import { researchAssumptions } from "../lib/workstation";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const BTC = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";

test("a new pane is split-adjusted; a pane saved before the control existed stays raw, as it was drawn", () => {
  const pane = createPane("p1", { symbol: AAPL, interval: "1d" });
  assert.equal(pane.equityAdjustment, "split");
  assert.equal(NEW_PANE_EQUITY_ADJUSTMENT, "split");

  const stored = JSON.parse(JSON.stringify(createWorkspace({ symbol: AAPL, interval: "1d" })));
  delete stored.panes[0].equityAdjustment; // a record written before CH-01
  const legacy = parseWorkspace(stored)!;
  assert.equal(legacy.panes[0]!.equityAdjustment, undefined, "nothing is written into an old record");
  assert.equal(paneEquityAdjustment(legacy.panes[0]!), "raw");
  // A pane added to that layout copies its neighbour: the layout stays on one series.
  assert.equal(paneEquityAdjustment(setPaneCount(legacy, 2).panes[1]!), "raw");
});

test("the series round-trips through the saved workspace, per pane, and an unreadable value costs only itself", () => {
  let ws = setPaneCount(createWorkspace({ symbol: AAPL, interval: "1d" }), 2);
  ws = setPaneEquityAdjustment(ws, "p2", "dividend");
  const restored = parseWorkspace(JSON.parse(JSON.stringify(ws)))!;
  assert.deepEqual(restored.panes.map((p) => p.equityAdjustment), ["split", "dividend"], "never synced to another pane");

  const damaged = JSON.parse(JSON.stringify(ws));
  damaged.panes[1].equityAdjustment = "smoothed";
  const kept = parseWorkspace(damaged);
  assert.ok(kept, "the layout survives");
  assert.equal(paneEquityAdjustment(kept.panes[1]!), "raw");
});

test("only a stock/ETF request carries an adjustment, so crypto and FX windows are exactly what they were", () => {
  assert.equal(requestAdjustment(AAPL, "split"), "split");
  assert.equal(requestAdjustment(BTC, "split"), undefined);
  assert.equal(requestAdjustment(EURUSD, "raw"), undefined);
  assert.equal(requestAdjustment("BTCUSDT", "split"), undefined);
  assert.equal(historyKey({ symbol: BTC, interval: "1h", bars: 100 }), `${BTC.toUpperCase()}|1h|100`);
  assert.notEqual(historyKey({ symbol: AAPL, interval: "1d", bars: 100, adjustment: "split" }),
    historyKey({ symbol: AAPL, interval: "1d", bars: 100, adjustment: "raw" }), "raw and adjusted are two series");
  const vp = profileRefinementPlan(AAPL, "1h", 0, 3_600_000, 1000, "split");
  assert.ok(vp?.key.endsWith("|split"));
  assert.equal(vp?.adjustment, "split");
});

test("the pane's adjustment reaches the candle request URL; a request that names none asks for raw", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ symbol: AAPL, interval: "1d", bars: [] }),
      { status: 200, headers: { "content-type": "application/json" } });
  });
  await loadCandleWindow({ symbol: AAPL, interval: "1d", bars: 10, adjustment: "split" }, new AbortController().signal);
  await api.candlesRange(AAPL, "1d", 0, 1, 10);
  assert.match(urls[0]!, /session=regular&adjustment=split&purpose=chart/);
  assert.match(urls.at(-1)!, /session=regular&adjustment=raw&purpose=chart/);
});

test("results name the series: the tester says when the chart draws another one", () => {
  assert.equal(equitySeriesLabel("split"), "Split-adjusted · IEX");
  assert.equal(equitySeriesLabel("raw", "iex"), "Raw · IEX");
  assert.deepEqual(strategySeriesNote("split", "split"), { value: "Split-adjusted · IEX", differs: null });
  const differs = strategySeriesNote("split", "raw").differs;
  assert.match(differs ?? "", /The chart is drawing raw prices; a strategy test always reads split-adjusted bars/);
  assert.equal(strategySeriesNote("split", undefined).differs, null, "a crypto chart has no series to compare");

  const same = pineMarketNotes({ adjustment: "split" }, "split");
  assert.deepEqual(same.map((row) => [row.label, row.value]), [["Prices", "Split-adjusted · IEX"]]);
  const other = pineMarketNotes({ adjustment: "split" }, "raw");
  assert.deepEqual(other.map((row) => row.label), ["Prices", "Chart"]);
  assert.equal(other[1]!.value, "draws raw prices");
  assert.deepEqual(pineMarketNotes({}, "raw"), [], "a non-stock strategy result is unchanged");
});

test("a stock backtest result names its price series and source", () => {
  const bt = {
    id: "b1", strategyId: 1, symbol: AAPL, timeframe: "1d", status: "done",
    startTime: "2020-01-01T00:00:00Z", endTime: "2021-01-01T00:00:00Z", params: { qty_cash: 930 }, initialCapital: 1000,
    commissionPct: 0, slippageTicks: 0, createdAt: "2026-01-01T00:00:00Z",
    executionTruth: { sizing: { mode: "fixed_cash", value: 930 } },
    resultProvenance: { sessionMode: "us_equity_regular", adjustmentMode: "split", accountCurrency: "USD",
      dataSource: { providerLabel: "Alpaca U.S. Equities", venueLabel: "Nasdaq", providerSymbol: "AAPL" } },
  } as unknown as Backtest;
  const row = runSettings(bt, []).find((r) => r.label === "Price series");
  assert.equal(row?.value, "Split-adjusted · Alpaca U.S. Equities");
  // Before the run: the form's assumptions said "RAW adjustment", which a stock run never read.
  assert.ok(researchAssumptions(AAPL).includes("split-adjusted prices"));
  assert.ok(!researchAssumptions(AAPL).some((item) => /\bRAW\b/.test(item)));
});
