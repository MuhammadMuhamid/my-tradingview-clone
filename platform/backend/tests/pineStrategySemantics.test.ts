/**
 * PINE-04: TradingView broker-emulator semantics of Pine strategies, on tiny
 * hand-made candles whose expected fills are worked out by hand in each test
 * (src/pine/strategy.ts). Complements the corpus comparison in
 * tests/pineCorrectness.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { Broker } from "../src/engine/broker";
import { PineInterpreter, PineRuntimeError } from "../src/pine/interpreter";

type Ohlc = [number, number, number, number];
function bars(rows: Ohlc[]): Bars {
  const time = rows.map((_, i) => Date.UTC(2024, 0, 1) + i * 3_600_000);
  return {
    symbol: "TESTUSDT", interval: "1h", time, closeTime: time.map((t) => t + 3_599_999),
    open: rows.map((r) => r[0]), high: rows.map((r) => r[1]), low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]), volume: rows.map(() => 1), length: rows.length,
  };
}
function run(src: string, rows: Ohlc[], overrides = {}) {
  const b = bars(rows);
  const broker = new Broker({ initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1_000 });
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: b.length - 1, broker, strategyOverrides: overrides });
  const trades = out.strategy!.closed.map((t) => ({
    entryBar: t.entryBar, exitBar: t.exitBar, entry: t.entryPrice, exit: t.exitPrice, qty: t.qty,
    pnl: Number(t.pnl!.toFixed(6)), id: t.exitId,
  }));
  return { out, trades };
}
const FLAT: Ohlc = [100, 101, 99, 100];

test("market entry fills at the next open; an exit placed with it protects the fill bar", () => {
  // Bar 0 signals. Bar 1 opens 100 (fill), its high 103 reaches the limit 102.
  const { trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 2)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("X", "L", limit = 102, stop = 95)`, [FLAT, [100, 103, 99.5, 101], FLAT]);
  assert.deepEqual(trades, [{ entryBar: 1, exitBar: 1, entry: 100, exit: 102, qty: 2, pnl: 4, id: "X" }]);
});

test("intrabar path: the open closer to the high walks high first, closer to the low walks low first", () => {
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 1
    strategy.exit("X", "L", limit = 105, stop = 95)`;
  // Bar 2 touches both 105 and 95. Open 104 is nearer the high 106 → TP first.
  const high = run(src, [FLAT, FLAT, [104, 106, 94, 100], FLAT]).trades;
  assert.equal(high[0]!.exit, 105);
  // Open 96 is nearer the low 94 → SL first.
  const low = run(src, [FLAT, FLAT, [96, 106, 94, 100], FLAT]).trades;
  assert.equal(low[0]!.exit, 95);
});

test("a stop the bar opens beyond fills at the open, minus slippage; limits get no slippage", () => {
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1, slippage = 2)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 1
    strategy.exit("X", "L", stop = 95)`;
  // Entry: market at bar 1 open 100 + 2 ticks = 100.02. Bar 2 gaps to 90: stop fills at 90 − 0.02.
  const t = run(src, [FLAT, FLAT, [90, 91, 89, 90], FLAT]).trades[0]!;
  assert.equal(t.entry, 100.02);
  assert.equal(t.exit, 89.98);
  const lim = run(src.replace("stop = 95", "limit = 101"), [FLAT, FLAT, [100.5, 102, 100, 101], FLAT]).trades[0]!;
  assert.equal(lim.exit, 101);
});

test("limit entry fills at its price, or at the open when the bar opens through it; it persists until filled", () => {
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, limit = 97)
if bar_index == 4
    strategy.close("L")`;
  // Bar 1/2 stay above 97; bar 3 dips to 96 → fill 97. Close at bar 5 open.
  const a = run(src, [FLAT, FLAT, FLAT, [99, 99.5, 96, 98], FLAT, [98, 99, 97, 98]]).trades;
  assert.deepEqual(a.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit]), [[3, 97, 5, 98]]);
  // Bar 1 opens at 95, below the limit: fills at the better open price.
  const b = run(src, [FLAT, [95, 96, 94, 95], FLAT, FLAT, FLAT, FLAT]).trades;
  assert.equal(b[0]!.entry, 95);
});

test("strategy.cancel removes a pending entry", () => {
  const { trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, limit = 97)
if bar_index == 1
    strategy.cancel("L")
if bar_index == 4
    strategy.close("L")`, [FLAT, FLAT, [99, 99.5, 96, 98], FLAT, FLAT, FLAT]);
  assert.deepEqual(trades, []);
});

test("trailing stop: activates at entry + trail_points, then trails trail_offset behind the best price", () => {
  // tick 0.01: trail_points 300 = 3.00, trail_offset 200 = 2.00. Entry 100 at bar 1 open.
  // Bar 2 (open 100, nearer the low): low 99.5 → high 108 activates at 103 and
  // carries the best to 108 → stop 106; then close 107 (no touch).
  // Bar 3 opens 107, falls to 105 → stop 106 fills.
  const { trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
strategy.exit("T", "L", trail_points = 300, trail_offset = 200)`,
  [FLAT, FLAT, [100, 108, 99.5, 107], [107, 107.5, 105, 105.5], FLAT]);
  assert.deepEqual(trades.map((t) => [t.exitBar, t.exit, t.id]), [[3, 106, "T"]]);
});

test("profit/loss are ticks from the entry fill; partial exits cannot reuse reserved quantity", () => {
  const { trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 4)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("TP1", "L", qty_percent = 50, profit = 200)
    strategy.exit("TP2", "L", profit = 500, loss = 300)`,
  [FLAT, [100, 103, 99.5, 102.5], [102.5, 106, 102, 105], FLAT]);
  // Entry 100 ×4. TP1: 2 at 102 on bar 1. TP2 (the remaining 2): 105 on bar 2.
  assert.deepEqual(trades.map((t) => [t.exitBar, t.exit, t.qty, t.id]), [[1, 102, 2, "TP1"], [2, 105, 2, "TP2"]]);
});

test("sizing: percent_of_equity at the signal close; pyramiding caps entries; commission types", () => {
  const pct = run(`//@version=5
strategy("t", initial_capital = 1000, default_qty_type = strategy.percent_of_equity, default_qty_value = 50,
     commission_type = strategy.commission.cash_per_order, commission_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`, [[100, 101, 99, 125], [110, 111, 109, 110], FLAT, [120, 121, 119, 120]]).trades[0]!;
  // 50% of 1000 at the bar-0 close 125 = 4 units, filled at the bar-1 open 110.
  assert.equal(pct.qty, 4);
  assert.equal(pct.pnl, (120 - 110) * 4 - 2);

  const pyr = run(`//@version=5
strategy("t", pyramiding = 2, default_qty_type = strategy.fixed, default_qty_value = 1,
     commission_type = strategy.commission.cash_per_contract, commission_value = 0.5)
if bar_index < 4
    strategy.entry("L" + str.tostring(bar_index), strategy.long)
if bar_index == 5
    strategy.close_all()
plot(strategy.opentrades, "n")`, [FLAT, FLAT, FLAT, FLAT, FLAT, FLAT, FLAT]);
  assert.equal(pyr.trades.length, 2, "two entries, the cap");
  assert.deepEqual(pyr.trades.map((t) => t.pnl), [-1, -1]);
});

test("process_orders_on_close fills at the signal close; close(immediately = true) fills at once", () => {
  const poc = run(`//@version=5
strategy("t", process_orders_on_close = true, default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`, [[100, 101, 99, 100.5], FLAT, [100, 101, 99, 99.25], FLAT]).trades;
  assert.deepEqual(poc.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit]), [[0, 100.5, 2, 99.25]]);

  const imm = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L", immediately = true)
plot(strategy.position_size, "pos")`, [FLAT, FLAT, [100, 101, 99, 99.25], FLAT]);
  assert.deepEqual(imm.trades.map((t) => [t.exitBar, t.exit]), [[2, 99.25]]);
  assert.equal(imm.out.plots[0]!.data[2], 0, "the script sees the position closed on the same bar");
});

test("a short entry closes the long and says so; short with a price is refused", () => {
  const { out, trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.entry("S", strategy.short)`, [FLAT, FLAT, FLAT, [103, 104, 102, 103], FLAT]);
  assert.deepEqual(trades.map((t) => [t.exitBar, t.exit, t.id]), [[3, 103, "S"]]);
  assert.ok(out.meta.warnings.some((w) => w.line === 6 && /short entries are not simulated/.test(w.message)));
  assert.throws(() => run(`//@version=5
strategy("t")
strategy.entry("S", strategy.short, limit = 90)`, [FLAT, FLAT]), (e: unknown) => e instanceof PineRuntimeError && e.line === 3);
});

test("declared strategy() properties are used; explicit overrides win; unsupported ones are refused", () => {
  const src = `//@version=5
strategy("t", initial_capital = 2500, commission_value = 0.2)
plot(strategy.initial_capital, "cap")`;
  const meta = PineInterpreter.compile(src).meta;
  assert.deepEqual(meta.strategy, { initialCapital: 2500, commissionType: "percent", commissionValue: 0.2 });
  assert.equal(run(src, [FLAT]).out.strategy!.settings.initialCapital, 2500);
  assert.equal(run(src, [FLAT]).out.strategy!.settings.qtyType, "cash", "undeclared sizing keeps the platform default");
  assert.equal(run(src, [FLAT], { initialCapital: 7000 }).out.strategy!.settings.initialCapital, 7000);
  assert.throws(() => run(`//@version=5
strategy("t", calc_on_order_fills = true)`, [FLAT]), /calc_on_order_fills/);
});

test("a strategy whose order calls run on every bar compiles (declaration pass) and runs without a broker", () => {
  const src = `//@version=5
strategy("t")
strategy.entry("L", strategy.long, limit = close * 0.99)
strategy.exit("X", "L", profit = 100, loss = 100)
strategy.cancel_all()
plot(strategy.position_size, "pos")`;
  assert.deepEqual(PineInterpreter.compile(src).errors, []);
  const b = bars([FLAT, FLAT, FLAT]);
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: 2 });
  assert.deepEqual(out.plots[0]!.data, [0, 0, 0]);
  assert.equal(out.strategy, undefined);
  // An indicator still may not place orders.
  assert.match(PineInterpreter.compile(`//@version=5
indicator("i")
strategy.entry("L", strategy.long)`).errors[0]?.message ?? "", /require a strategy\(\) script/);
});

test("RESBT-02 report: an entry that can fire on bar 0 (if bar_index < 3) compiles and trades", () => {
  const src = `//@version=5
strategy("s", overlay = true, default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index < 3
    strategy.entry("L", strategy.long)
if bar_index == 4
    strategy.close("L")`;
  // The declaration pass executes bar 0, where the entry branch is taken.
  assert.deepEqual(PineInterpreter.compile(src).errors, []);
  const { trades } = run(src, [FLAT, FLAT, FLAT, FLAT, FLAT, FLAT]);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.exitBar]), [[1, 5]]);
});

// ── PINEFIX-01: the market's fill rules (RESBT-02 BrokerOptions) in the Pine emulator ──

const T0 = Date.UTC(2024, 0, 1);
const HOUR = 3_600_000;
function runOn(src: string, rows: Ohlc[], opts: Partial<ConstructorParameters<typeof Broker>[0]>) {
  const b = bars(rows);
  const broker = new Broker({ initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1_000, ...opts });
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: b.length - 1, broker });
  const trades = out.strategy!.closed.map((t) => ({
    entryBar: t.entryBar, exitBar: t.exitBar, entry: Number(t.entryPrice.toFixed(8)), exit: Number(t.exitPrice!.toFixed(8)),
    qty: Number(t.qty.toFixed(8)), pnl: Number(t.pnl!.toFixed(6)),
  }));
  return { out, trades, broker };
}

test("PINEFIX-01: half-spread on a long round trip — buy at the ask, target triggers on mid and sells at the bid", () => {
  // Half-spread 0.50 from bar 0's open, 1.00 from bar 2's open. strategy() sets slippage 1 tick and no spread:
  // the spread is the market's, not a strategy property, so the declaration cannot remove it.
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 2, slippage = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("X", "L", limit = 105, stop = 95)`;
  const halfSpread = { times: [T0, T0 + 2 * HOUR], values: [0.5, 1.0] };
  const { trades, broker } = runOn(src, [FLAT, FLAT, [104, 105, 103, 104.5], FLAT], { halfSpread });
  // Entry: bar 1 open 100 + slippage 0.01 + half-spread at bar 1's open (0.50) = 100.51.
  // Exit: bar 2's mid high 105 reaches the limit 105 (the bid, 104, never does — levels trigger on mid,
  // as the native broker's targets do); the sell fills at 105 − half-spread at bar 2's open (1.00) = 104.00,
  // no slippage on a limit. P&L = (104.00 − 100.51) × 2 = 6.98. Spread paid = 0.50 × 2 + 1.00 × 2 = 3.00.
  assert.deepEqual(trades, [{ entryBar: 1, exitBar: 2, entry: 100.51, exit: 104, qty: 2, pnl: 6.98 }]);
  assert.equal(broker.spreadPaid, 3);
  // process_orders_on_close: a close-time fill pays the spread in force at the bar's close time. The table
  // adds 2.00 from 30 min into bar 2: entry at bar 0's close 100 + 0.50 = 100.50; strategy.close on bar 2
  // fills at bar 2's close 104.5 − 2.00 = 102.50. P&L = (102.50 − 100.50) × 2 = 4.00.
  const poc = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 2, process_orders_on_close = true)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`;
  const late = { times: [T0, T0 + 2 * HOUR, T0 + 2.5 * HOUR], values: [0.5, 1.0, 2.0] };
  assert.deepEqual(runOn(poc, [FLAT, FLAT, [104, 105, 103, 104.5], FLAT], { halfSpread: late }).trades,
    [{ entryBar: 0, exitBar: 2, entry: 100.5, exit: 102.5, qty: 2, pnl: 4 }]);
});

test("PINEFIX-01: whole-unit sizing floors buys to the step, after a percent entry is cut to the cash; below one step is skipped", () => {
  const roundTrip = (decl: string) => `//@version=5
strategy("t"${decl})
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 1
    strategy.close("L")`;
  // Cash 250 at bar 0's close 100 = 2.5 shares → 2. Fill at bar 1's open 100, close at bar 2's open 100.
  const cash = runOn(roundTrip(""), [FLAT, FLAT, FLAT], { qtyCash: 250, entryQtyStep: 1 });
  assert.deepEqual(cash.trades.map((t) => t.qty), [2]);
  // 100% of equity 1000 at the close 100 = 10 shares; bar 1 opens 101, so 10 × 101 = 1010 > 1000 cash:
  // reduced to 1000 / 101 = 9.90 shares, then floored to 9 (not rounded up past the cash).
  const pct = runOn(roundTrip(", default_qty_type = strategy.percent_of_equity, default_qty_value = 100"),
    [FLAT, [101, 101, 101, 101], FLAT], { initialCapital: 1_000, entryQtyStep: 1 });
  assert.deepEqual(pct.trades.map((t) => [t.entry, t.qty]), [[101, 9]]);
  // An explicit fractional qty floors too: 2.9 → 2.
  const explicit = runOn(roundTrip(", default_qty_type = strategy.fixed, default_qty_value = 2.9"), [FLAT, FLAT, FLAT], { entryQtyStep: 1 });
  assert.deepEqual(explicit.trades.map((t) => t.qty), [2]);
  // Cash 50 at 100 = 0.5 share → 0: no trade, and the run says why.
  const none = runOn(roundTrip(""), [FLAT, FLAT, FLAT], { qtyCash: 50, entryQtyStep: 1 });
  assert.deepEqual(none.trades, []);
  // UNITSKIP-01: the order size, not the account, was short — it names the order, the price and the size that buys one.
  assert.ok(none.out.meta.warnings.some((w) => w.message === "1 entry was skipped: the order was for less than one whole unit "
    + "(0.5 unit at 100; this market trades in whole units). Raise the order size to at least 100 (one unit at that price, fees included)."),
  JSON.stringify(none.out.meta.warnings));
  assert.ok(!none.out.meta.warnings.some((w) => /cost more than the cash available/.test(w.message)));
  assert.deepEqual(none.out.strategy!.belowOneUnit, { count: 1, time: T0 + HOUR, price: 100, qty: 0.5, unitCost: 100, cashFree: 10_000 });
  // An ounce market says ounce.
  const ounce = runOn(roundTrip(""), [FLAT, FLAT, FLAT], { qtyCash: 50, entryQtyStep: 1, entryUnit: "ounce" });
  assert.ok(ounce.out.meta.warnings.some((w) => /less than one whole ounce \(0\.5 ounce at 100; this market trades in whole ounces\)/.test(w.message)));
  // No step (crypto, fractional stocks): unchanged, 50 / 100 = 0.5.
  assert.deepEqual(runOn(roundTrip(""), [FLAT, FLAT, FLAT], { qtyCash: 50 }).trades.map((t) => t.qty), [0.5]);
});

test("PINEFIX-01: a cash-sized entry the gap or the ask makes dearer than the cash available is skipped, not cut", () => {
  // TradingView "will not enter a trade if it does not have sufficient capital" (support 43000478450).
  // Capital 1000, cash 1000 per entry, whole units, half-spread 1. Bar 0 signals at close 100: 1000 / 100 = 10 units;
  // bar 1 opens 100, the ask is 101: 10 × 101 = 1010 > 1000 → skipped. Bar 2 signals at close 99: 1000 / 99 = 10.1 → 10
  // units; bar 3 opens 100, ask 101: 1010 > 1000 → skipped. No trade; two skips in the warnings.
  const src = `//@version=5
strategy("t")
if bar_index == 0 or bar_index == 2
    strategy.entry("L", strategy.long)
if bar_index == 1
    strategy.close("L")`;
  const rows: Ohlc[] = [FLAT, FLAT, [99, 99, 99, 99], FLAT, FLAT];
  const market = { initialCapital: 1_000, entryQtyStep: 1, halfSpread: { times: [T0], values: [1] } };
  const skipped = runOn(src, rows, market);
  assert.deepEqual(skipped.trades, []);
  assert.ok(skipped.out.meta.warnings.some((w) => /2 entries were skipped: the order cost more than the cash available/.test(w.message)));
  assert.ok(!skipped.out.meta.warnings.some((w) => /reduced/.test(w.message)));
  // Cash 930 leaves room: 930 / 100 = 9.3 → 9 units × ask 101 = 909 ≤ 1000. Closed at bar 2's open 99 at the bid 98:
  // P&L = (98 − 101) × 9 = −27.
  const fits = runOn(src, rows, { ...market, qtyCash: 930 });
  assert.deepEqual(fits.trades, [{ entryBar: 1, exitBar: 2, entry: 101, exit: 98, qty: 9, pnl: -27 }]);
});
