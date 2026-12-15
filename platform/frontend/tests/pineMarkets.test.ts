/**
 * PINE-MKT: what an applied Pine study sends, and what its legend says.
 *
 * A study on a non-Binance chart used to be refused in the browser ("The Pine
 * engine reads the Binance Spot candle store") and its legend said "Not
 * available for this instrument". The server now runs indicators on the bars
 * the chart draws, so the study sends the chart's canonical id; a Binance Spot
 * pair still goes as the ticker its store path takes.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  PINE_NOT_ADDRESSABLE, pineRunFault, pineRunStatus, pineRunSymbol, runIndicator, type AppliedIndicator,
} from "../lib/indicators";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const BINANCE = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("a Binance Spot pair runs as its ticker; any other market as its canonical id", () => {
  assert.equal(pineRunSymbol(BINANCE), "BTCUSDT");
  assert.equal(pineRunSymbol("BTCUSDT"), "BTCUSDT");
  assert.equal(pineRunSymbol(COINBASE), COINBASE);
  assert.equal(pineRunSymbol("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash"), "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash");
  assert.equal(pineRunSymbol("not a symbol!"), null);
});

test("the legend names the refusals it can, in product words", () => {
  assert.equal(pineRunStatus("Strategy tests run on Binance Spot pairs; indicators work on this chart."),
    "Strategy tests run on Binance Spot pairs");
  assert.equal(pineRunStatus("Needs your connection — add your free Alpaca account"), "Needs your connection to this market");
  assert.equal(pineRunStatus("Binance is not available from this location"), "Market data is not available from this location");
  assert.equal(pineRunStatus("market data unavailable: Binance is not available from this location"),
    "Market data is not available from this location");
  assert.equal(pineRunStatus(PINE_NOT_ADDRESSABLE), "Not available for this instrument");
  // Anything else stays the generic sentence — never the server's words.
  assert.equal(pineRunStatus("market data unavailable: fetch failed"), "Could not run on this chart");
  for (const raw of ["Needs your connection — add your free Alpaca account", "market data unavailable: fetch failed"]) {
    assert.doesNotMatch(pineRunFault(raw), /Alpaca|fetch failed/, raw);
    assert.match(pineRunFault(raw), /Nothing was added to the chart\.$/);
  }
  assert.equal(pineRunFault("Strategy tests run on Binance Spot pairs; indicators work on this chart."),
    "Strategy tests run on Binance Spot pairs; indicators work on this chart. Nothing was added to the chart.");
});

const study = (): AppliedIndicator => ({
  key: "k1", scriptId: null, name: "Bars", source: '//@version=5\nindicator("Bars")\nplot(close)', params: {},
  visible: true, loading: true, error: null, inputs: [], overlays: [], decorations: [], barColors: [], markers: [],
  drawings: { lines: [], boxes: [], labels: [], tables: [], polylines: [], linefills: [] }, trades: [],
} as unknown as AppliedIndicator);

test("an applied study on a Coinbase chart asks the run route with the chart's canonical id", async () => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ code: "pine_strategy_binance_spot_only",
      error: "Strategy tests run on Binance Spot pairs; indicators work on this chart." }),
    { status: 422, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const ctx = { symbol: COINBASE, timeframe: "1h" as const,
    startTime: "2026-06-01T00:00:00.000Z", endTime: "2026-06-10T00:00:00.000Z" };
  const out = await runIndicator(study(), ctx);
  assert.equal(bodies.length, 1, "the study was sent, not refused in the browser");
  assert.equal(bodies[0]!.symbol, COINBASE);
  assert.equal(pineRunStatus(out.error), "Strategy tests run on Binance Spot pairs");

  bodies.length = 0;
  await runIndicator(study(), { ...ctx, symbol: BINANCE });
  assert.equal(bodies[0]!.symbol, "BTCUSDT", "a Binance Spot pair keeps the store path's ticker");
});
