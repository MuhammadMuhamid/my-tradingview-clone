/**
 * PINE-03 batch 2 (most frequent blockers in the repo's own scripts):
 * strategy.initial_capital (11 of 26 scripts), strategy.closedtrades.*(n),
 * win/loss counters, sizing/commission enums, input.time, and the plain
 * lower-timeframe request.security sentence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { Broker } from "../src/engine/broker";
import { PineInterpreter } from "../src/pine/interpreter";

function bars(n = 60): Bars {
  const time = Array.from({ length: n }, (_, i) => Date.UTC(2024, 0, 1) + i * 3_600_000);
  // A sawtooth: up 1 per bar for 5 bars, then down 1.5 per bar for 5.
  const close = time.map((_, i) => 100 + (i % 10 < 5 ? i % 10 : 5 - 1.5 * (i % 10 - 5)));
  return {
    symbol: "TESTUSDT", interval: "1h", time, closeTime: time.map((t) => t + 3_599_999),
    open: close.slice(), high: close.map((c) => c + 0.5), low: close.map((c) => c - 0.5),
    close, volume: time.map(() => 10), length: n,
  };
}
const B = bars();

test("strategy.* account values and closed-trade accessors read the broker", () => {
  const broker = new Broker({ initialCapital: 5_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 100 });
  const out = new PineInterpreter(`//@version=5
strategy("s", initial_capital = 5000, default_qty_type = strategy.cash, commission_type = strategy.commission.percent)
if bar_index % 10 == 0
    strategy.entry("L", strategy.long)
if bar_index % 10 == 4
    strategy.close("L")
n = strategy.closedtrades
plot(strategy.initial_capital, "cap")
plot(n, "n")
plot(strategy.wintrades, "wins")
plot(strategy.losstrades, "losses")
plot(strategy.grossprofit - strategy.grossloss - strategy.netprofit, "gross_minus_net")
plot(n > 0 ? strategy.closedtrades.profit(n - 1) : na, "last_profit")
plot(n > 0 ? strategy.closedtrades.exit_price(n - 1) - strategy.closedtrades.entry_price(n - 1) : na, "last_move")
plot(n > 0 ? strategy.closedtrades.size(n - 1) : na, "last_size")
plot(strategy.closedtrades.entry_price(n), "out_of_range")
plot(strategy.cash == "cash" ? 1 : 0, "enum")
`).run({ bars: B, startIdx: 0, endIdx: B.length - 1, broker });
  const last = Object.fromEntries(out.plots.map((p) => [p.title, p.data.at(-1)]));
  const closed = broker.closed;
  assert.ok(closed.length >= 4);
  const t = closed.at(-1)!;
  assert.equal(last.cap, 5000);
  assert.equal(last.n, closed.length);
  assert.equal(last.wins, closed.filter((x) => (x.pnl ?? 0) > 0).length);
  assert.equal(last.losses, closed.filter((x) => (x.pnl ?? 0) < 0).length);
  assert.ok(Math.abs(last.gross_minus_net as number) < 1e-9);
  assert.equal(last.last_profit, t.pnl);
  assert.equal(last.last_move, t.exitPrice! - t.entryPrice);
  assert.equal(last.last_size, t.qty);
  assert.equal(last.out_of_range, null);
  assert.equal(last.enum, 1);
});

test("strategy.initial_capital outside a run is Pine's default 1,000,000", () => {
  const out = new PineInterpreter(`//@version=5
indicator("i")
plot(strategy.initial_capital)
`).run({ bars: B, startIdx: 0, endIdx: B.length - 1 });
  assert.equal(out.plots[0]!.data.at(-1), 1_000_000);
});

test("input.time returns its timestamp default and is listed as a numeric input", () => {
  const src = `//@version=5
indicator("t")
start = input.time(timestamp("2024-01-01T05:00:00Z"), "Start")
plot(time >= start ? 1 : 0, "after")
`;
  const { meta, errors } = PineInterpreter.compile(src);
  assert.deepEqual(errors, []);
  assert.deepEqual(meta.inputs.map((i) => [i.key, i.type, i.defval]), [["start", "int", Date.UTC(2024, 0, 1, 5)]]);
  const d = new PineInterpreter(src).run({ bars: B, startIdx: 0, endIdx: B.length - 1 }).plots[0]!.data;
  assert.deepEqual(d.slice(0, 7), [0, 0, 0, 0, 0, 1, 1]);
});

test("request.security for a LOWER timeframe says so in a sentence", () => {
  assert.throws(
    () => new PineInterpreter(`//@version=5
indicator("x")
plot(request.security(syminfo.tickerid, "15", close))
`).run({ bars: B, startIdx: 0, endIdx: B.length - 1 }),
    (err: Error & { line?: number }) =>
      /asks for '15', a lower timeframe than the chart's '1h'/.test(err.message) && err.line === 3 &&
      !/RunOptions/.test(err.message),
  );
});
