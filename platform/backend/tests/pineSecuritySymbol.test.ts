/**
 * X-20: `request.security` must not answer for another symbol with the
 * chart's own bars. PINEXS-01: another symbol now reads its OWN feed
 * (`RunOptions.symbolFeeds`, tested in pineSecurityCrossSymbol.test.ts); with
 * no feed loaded for it, it is still a script error naming the symbol.
 *
 * The engine is only ever handed the chart's instrument (and, for another
 * timeframe, the same instrument's coarser bars), so a script asking for
 * ETHUSDT on a BTCUSDT chart used to be evaluated on BTCUSDT and return
 * plausible, wrong numbers. Until other symbols can be loaded it is a script
 * error that names the symbol; every spelling of the chart's own symbol keeps
 * working.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PineInterpreter, sameSymbol } from "../src/pine/interpreter";
import { executePine } from "../src/pine/runner.worker";
import type { Bars } from "../src/engine/mtf";

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 1);

function feed(symbol: string, interval: "15m" | "1h", stepMs: number, count: number,
  f: (i: number) => number): Bars {
  const time: number[] = [], open: number[] = [], high: number[] = [];
  const low: number[] = [], close: number[] = [], volume: number[] = [], closeTime: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = f(i);
    time.push(T0 + i * stepMs);
    open.push(v); high.push(v + 1); low.push(v - 1); close.push(v); volume.push(1);
    closeTime.push(T0 + (i + 1) * stepMs - 1);
  }
  return { symbol, interval, time, open, high, low, close, volume, closeTime, length: count };
}

const CHART = feed("BTCUSDT", "15m", 15 * MIN, 32, (i) => 100 + i);
const HOURLY = feed("BTCUSDT", "1h", 60 * MIN, 8, (i) => 500 + i);

const script = (symbol: string, tf = "timeframe.period", fn = "request.security") =>
  `//@version=5\nindicator("x")\nplot(${fn}(${symbol}, ${tf}, close), "v")`;

function run(source: string, htf?: Record<string, Bars>) {
  return new PineInterpreter(source).run({ bars: CHART, startIdx: 0, endIdx: CHART.length - 1, htf });
}

const MESSAGE = (symbol: string): RegExp => new RegExp(
  `asks for ${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*, another instrument than the chart's \\(BTCUSDT\\), `
  + "and its bars were not loaded for this run");

for (const other of ['"ETHUSDT"', '"BINANCE:ETHUSDT"', '"COINBASE:BTCUSDT"', '"BTCUSDT.P"']) {
  test(`X-20 — request.security(${other}) on a BTCUSDT chart is a script error naming it`, () => {
    assert.throws(() => run(script(other)), MESSAGE(JSON.parse(other)));
  });
}

test("X-20 — another symbol on another timeframe is refused for the symbol, not answered from BTC's hourly bars", () => {
  assert.throws(() => run(script('"BINANCE:ETHUSDT"', '"60"'), { "60": HOURLY }),
    MESSAGE("BINANCE:ETHUSDT"));
});

test("X-20 — request.security_lower_tf for another symbol is refused the same way", () => {
  assert.throws(() => run(script('"ETHUSDT"', "timeframe.period", "request.security_lower_tf")),
    MESSAGE("ETHUSDT"));
});

test("X-20 — a cross-symbol script still COMPILES; the error comes when it runs on a chart", () => {
  const { errors } = PineInterpreter.compile(script('"BINANCE:ETHUSDT"'));
  assert.deepEqual(errors, []);
});

for (const own of ["syminfo.tickerid", "syminfo.ticker", '"BTCUSDT"', '"BINANCE:BTCUSDT"', '"binance:btcusdt"', '""']) {
  test(`X-20 — request.security(${own}) is the chart's own symbol and still works`, () => {
    const out = run(script(own));
    const plot = out.plots.find((p) => p.title === "v");
    assert.ok(plot, "no plot");
    assert.deepEqual(plot.data, CHART.close);
  });
}

test("X-20 — the chart's own symbol on another timeframe still reads that timeframe's feed", () => {
  const out = run(script('"BINANCE:BTCUSDT"', '"60"'), { "60": HOURLY });
  const values = out.plots.find((p) => p.title === "v")!.data;
  // The 4th 15m bar closes with the first hour; from then on it is an hourly close.
  assert.equal(values[3], 500);
  assert.equal(values[31], 507);
});

test("X-20 — through the worker the refusal is a script error the chart shows, not a crash", () => {
  const res = executePine({
    source: script('"BINANCE:ETHUSDT"'), bars: CHART, startIdx: 0, endIdx: CHART.length - 1,
    broker: null, timeBudgetMs: 5_000,
  });
  assert.equal(res.kind, "script-error");
  assert.match(res.kind === "script-error" ? res.errors[0]!.message : "", MESSAGE("BINANCE:ETHUSDT"));
  assert.equal(res.kind === "script-error" ? res.errors[0]!.line : 0, 3);
});

test("X-20 — sameSymbol: the forms of the chart's own ticker", () => {
  assert.equal(sameSymbol("BTCUSDT", "BTCUSDT"), true);
  assert.equal(sameSymbol(" binance:BTCUSDT ", "BTCUSDT"), true);
  assert.equal(sameSymbol("", "BTCUSDT"), true);
  assert.equal(sameSymbol("BYBIT:BTCUSDT", "BTCUSDT"), false);
  assert.equal(sameSymbol("ETHUSDT", "BTCUSDT"), false);
  assert.equal(sameSymbol("BTCUSDT.P", "BTCUSDT"), false);
});
