/**
 * PINE-04 independent review: Pine strategy fills checked against TradingView's
 * DOCUMENTED broker-emulator rules, not against any implementation.
 *
 * Every expected number below was worked out by hand from the quoted doc rule
 * before the engine was run, with the arithmetic in the comments. These cases
 * show only what they test: the doc rules quoted here, on tiny candles. They do
 * not show parity with a live TradingView run.
 *
 * Sources (fetched 2026-12-16):
 *   [S]   https://www.tradingview.com/pine-script-docs/concepts/strategies/
 *   [P]   https://tradingview.com/support/solutions/43000628599-strategy-properties
 *   [R3]  https://in.tradingview.com/pine-script-reference/v3/ (strategy.exit remarks)
 *   [V6]  https://www.tradingview.com/pine-script-docs/migration-guides/to-pine-version-6/
 *
 * Fixture conventions: tick 0.01; candles are [open, high, low, close]. A script
 * runs on a bar's close, so an order placed on bar k is first processed on bar k+1.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bars } from "../src/engine/mtf";
import { Broker } from "../src/engine/broker";
import { PineInterpreter } from "../src/pine/interpreter";

type Ohlc = [number, number, number, number];
function bars(rows: Ohlc[]): Bars {
  const time = rows.map((_, i) => Date.UTC(2024, 0, 1) + i * 3_600_000);
  return {
    symbol: "TESTUSDT", interval: "1h", time, closeTime: time.map((t) => t + 3_599_999),
    open: rows.map((r) => r[0]), high: rows.map((r) => r[1]), low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]), volume: rows.map(() => 1), length: rows.length,
  };
}
const r6 = (x: number) => Number(x.toFixed(6));
function run(src: string, rows: Ohlc[]) {
  const b = bars(rows);
  const broker = new Broker({ initialCapital: 10_000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1_000 });
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: b.length - 1, broker });
  const trades = out.strategy!.closed.map((t) => ({
    entryBar: t.entryBar, entry: r6(t.entryPrice), exitBar: t.exitBar, exit: r6(t.exitPrice!),
    qty: r6(t.qty), pnl: r6(t.pnl!), comm: r6(t.commission ?? 0), id: t.exitId,
  }));
  return { out, trades };
}
const plot = (out: ReturnType<typeof run>["out"], title: string) => out.plots.find((p) => p.title === title)!.data;

test("TV-1 market order fills at the next bar's open", () => {
  // [S] "the next tick on which an order can fill is at the open of the following bar"
  //     ("fills on the next available tick, which is at the open of bar 21").
  // Entry signal bar 0 → fills bar 1 open 102. Close signal bar 2 → fills bar 3 open 105.
  // P/L = (105 − 102) × 3 = 9.
  const { trades } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 3)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`, [[100, 101, 99, 100], [102, 103, 101, 102], [104, 106, 103, 104.5], [105, 106, 104, 105]]);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit, t.qty, t.pnl]), [[1, 102, 3, 105, 3, 9]]);
});

test("TV-2 process_orders_on_close fills market orders at the signal bar's close", () => {
  // [P] "with this setting turned on, they will be executed on the same Close that the order is created on".
  // [S] with true the emulator fills "immediately, on the same tick".
  // Same candles as TV-1: entry at bar 0 close 100, exit at bar 2 close 104.5. P/L = 4.5 × 3 = 13.5.
  const { trades } = run(`//@version=5
strategy("t", process_orders_on_close = true, default_qty_type = strategy.fixed, default_qty_value = 3)
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`, [[100, 101, 99, 100], [102, 103, 101, 102], [104, 106, 103, 104.5], [105, 106, 104, 105]]);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit, t.pnl]), [[0, 100, 2, 104.5, 13.5]]);
});

test("TV-3 price orders the bar gaps through fill at the open (limit entry, stop entry, limit exit)", () => {
  // [S] "the emulator assumes that no gaps exist inside each chart bar"; when price crosses
  //     the level between bars "the emulator fills the order at the opening price of the bar
  //     following the gap". Limit: "at that value or a better price"; [S] "Strategies can fill
  //     limit orders at better prices and stop orders at worse prices".
  const tail = `
if bar_index == 2
    strategy.close("L")`;
  // (a) buy limit 95; bar 1 opens 93 (below 95) → fill 93. Exit bar 3 open 96. P/L = 3 × 1 = 3.
  const lim = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, limit = 95)` + tail,
  [[100, 101, 99, 100], [93, 94, 92, 93.5], [94, 95, 93, 94], [96, 97, 95, 96]]).trades;
  assert.deepEqual(lim.map((t) => [t.entryBar, t.entry, t.exit, t.pnl]), [[1, 93, 96, 3]]);
  // (b) buy stop 105; bar 1 opens 107 (above 105) → fill 107 (worse than the stop). Exit bar 3 open 110.
  //     P/L = (110 − 107) × 1 = 3.
  const stp = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, stop = 105)` + tail,
  [[100, 101, 99, 100], [107, 108, 106, 107.5], [108, 109, 107, 108], [110, 111, 109, 110]]).trades;
  assert.deepEqual(stp.map((t) => [t.entryBar, t.entry, t.exit, t.pnl]), [[1, 107, 110, 3]]);
  // (c) exit limit 104 (take-profit) for an entry filled at bar 1 open 100; bar 2 opens 106 →
  //     exit fills at 106 (better than 104). P/L = 6.
  const tp = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("X", "L", limit = 104)`,
  [[100, 101, 99, 100], [100, 101, 99.5, 100.5], [106, 107, 105, 106], [106, 107, 105, 106]]).trades;
  assert.deepEqual(tp.map((t) => [t.exitBar, t.exit, t.pnl, t.id]), [[2, 106, 6, "X"]]);
});

test("TV-4 a limit entry fills when price reaches its level, never when it stays above", () => {
  // [S] when price reaches or passes the level, "the broker emulator fills the order at that value
  //     or a better price"; [P] Verify Price at 0: "limit orders are filled ... as soon as the price
  //     indicated in the order is reached".
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, limit = 95)
plot(strategy.position_size, "pos")`;
  // (a) lows 95.01 at best → never reached: no trade, flat throughout.
  const a = run(src, [[100, 101, 99, 100], [97, 98, 95.01, 96], [96, 97, 95.5, 96], [96, 97, 95.02, 96]]);
  assert.equal(a.out.strategy!.closed.length, 0);
  assert.deepEqual(plot(a.out, "pos"), [0, 0, 0, 0]);
  // (b) bar 2 low exactly 95.00 → reached: long 1 @ 95 from bar 2.
  const b = run(src, [[100, 101, 99, 100], [97, 98, 95.01, 96], [96, 97, 95, 96], [96, 97, 95.5, 96]]);
  assert.deepEqual(plot(b.out, "pos"), [0, 0, 1, 1]);
  assert.equal(b.out.strategy!.avgPrice, 95);
});

test("TV-5 stop-limit: the stop creates a limit order, which then needs its own price", () => {
  // [S] "a stop-limit order creates a subsequent limit order to fill at the specified limit price".
  // Buy stop 105 limit 104. Bar 1 [103,106,103.5,104.5]: open 103 is nearer the low (0.5 vs 3)
  // → O→L→H→C; the high 106 reaches the stop → buy limit 104 becomes active; the rest of the
  // bar (106 → 104.5) never trades at or below 104 → no fill.
  // Bar 2 [104.5,105,103.8,104]: open nearer the high (0.5 vs 0.7) → O→H→L→C; low 103.8 reaches
  // 104 → fill at 104 on bar 2.
  const { out } = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long, stop = 105, limit = 104)
plot(strategy.position_size, "pos")`, [[100, 101, 99, 100], [103, 106, 102.5, 104.5], [104.5, 105, 103.8, 104], [104, 105, 103, 104]]);
  assert.deepEqual(plot(out, "pos"), [0, 0, 1, 1]);
  assert.equal(out.strategy!.avgPrice, 104); // position_size 0 → 1 on bar 2 (above) = entry bar 2
});

test("TV-6 profit and loss both inside one bar: the open's nearer extreme is walked first (both directions)", () => {
  // [S] open nearer the high: "open → high → low → close"; nearer the low: "open → low → high → close".
  // [S] "The profit and loss parameters accept relative values representing the number of ticks".
  // [S] one strategy.exit call "fills the only the first triggered one and automatically cancels the others".
  // Entry at bar 1 open 100. profit = loss = 400 ticks × 0.01 = 4.00 → TP 104, SL 96. qty 2.
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 2)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("X", "L", profit = 400, loss = 400)`;
  const pre: Ohlc[] = [[100, 101, 99, 100], [100, 101, 99.5, 100.5]];
  // (a) bar 2 [101,105,95,100]: open→high 4, open→low 6 → high first → TP 104. P/L = 4 × 2 = 8.
  const a = run(src, [...pre, [101, 105, 95, 100], [100, 101, 99, 100]]).trades;
  assert.deepEqual(a.map((t) => [t.exitBar, t.exit, t.pnl]), [[2, 104, 8]]);
  // (b) bar 2 [99,105,95,100]: open→high 6, open→low 4 → low first → SL 96. P/L = −4 × 2 = −8.
  const b = run(src, [...pre, [99, 105, 95, 100], [100, 101, 99, 100]]).trades;
  assert.deepEqual(b.map((t) => [t.exitBar, t.exit, t.pnl]), [[2, 96, -8]]);
});

test("TV-7 trailing stop: trail_points activates, trail_offset trails; exit on a later bar and on the activation bar", () => {
  // [S] trail_points: "Its value represents the tick distance from the entry price required to
  //     activate the trailing stop"; "The trail_offset parameter accepts a value representing the
  //     order's trail offset as a specified number of ticks". Intrabar path per TV-6.
  // Entry at bar 1 open 100. trail_points 500 → activation 105; trail_offset 200 → 2.00 behind the best.
  const src = `//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("L", strategy.long)
    strategy.exit("T", "L", trail_points = 500, trail_offset = 200)`;
  const pre: Ohlc[] = [[100, 101, 99, 100], [100, 101, 99.5, 100.5], [100, 104, 99, 103]]; // bar 2 high 104 < 105: inactive
  // (a) bar 3 [103,108,102.5,107]: open nearer low (0.5 vs 5) → O→L→H→C. Up-leg passes 105 (active),
  //     best 108 → stop 106; 108 → 107 never reaches 106.
  //     bar 4 [107,107.5,104,105]: open nearer high (0.5 vs 3) → O→H→L→C: 107.5 is not a new high
  //     (best stays 108, stop stays 106); the down-leg reaches 106 → exit 106. P/L = 6.
  //     CORRECTED after the first run: as authored this expected 105.50 (best 107.5), which misread
  //     [S] "The exit order does not change its price level when the price decreases or does not
  //     reach a new high" / the stop keeps "a maximum distance of trailOffsetInput ticks from the
  //     best value". Run-1 output is in C/EVIDENCE/pine04-review/tvdocs-run1-as-authored.txt.
  const a = run(src, [...pre, [103, 108, 102.5, 107], [107, 107.5, 104, 105], [105, 106, 104, 105]]).trades;
  assert.deepEqual(a.map((t) => [t.exitBar, t.exit, t.pnl, t.id]), [[4, 106, 6, "T"]]);
  // (c) the stop ratchets on a later new high: bar 4 [107,110,107,109.5] (open nearer the low,
  //     O→L→H→C; 107 > 106, no fill; new best 110 → stop 108); bar 5 [109,109.5,107,107.5] (open
  //     nearer the high) falls through 108 → exit 108. P/L = 8.
  const c = run(src, [...pre, [103, 108, 102.5, 107], [107, 110, 107, 109.5], [109, 109.5, 107, 107.5], [107, 108, 106, 107]]).trades;
  assert.deepEqual(c.map((t) => [t.exitBar, t.exit, t.pnl]), [[5, 108, 8]]);
  // (b) bar 3 [103,108,102.5,105]: same path, best 108 → stop 106, then 108 → 105 crosses 106 → exit 106
  //     on the activation bar. P/L = 6.
  const b = run(src, [...pre, [103, 108, 102.5, 105], [105, 106, 104, 105]]).trades;
  assert.deepEqual(b.map((t) => [t.exitBar, t.exit, t.pnl]), [[3, 106, 6]]);
});

test("TV-8 pyramiding caps open entries until one closes", () => {
  // [S] once the limit is reached, "the strategy does not execute new orders from subsequent calls
  //     to the command until at least one of those trades closes"; [P] pyramiding "specifies the
  //     maximum number of successive entries allowed in the same direction".
  // pyramiding = 2; strategy.entry("L") on bars 0..3 (market). Opens rise 100,101,…
  //   bar 0 signal → fill bar 1 @101; bar 1 signal → fill bar 2 @102; bars 2, 3: 2 open → no effect.
  //   close_all on bar 5 → both close at bar 6 open 106. P/L = (106−101) + (106−102) = 5 + 4.
  //   entry again on bar 7 → fills bar 8 @108 (a slot is free again) → 1 open trade at the end.
  const rows: Ohlc[] = Array.from({ length: 9 }, (_, i) => [100 + i, 100.5 + i, 99.5 + i, 100 + i] as Ohlc);
  const { out, trades } = run(`//@version=5
strategy("t", pyramiding = 2, default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index <= 3 or bar_index == 7
    strategy.entry("L", strategy.long)
if bar_index == 5
    strategy.close_all()
plot(strategy.opentrades, "n")`, rows);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit, t.pnl]), [[1, 101, 6, 106, 5], [2, 102, 6, 106, 4]]);
  assert.deepEqual(plot(out, "n"), [0, 1, 2, 2, 2, 2, 0, 0, 1]);
  assert.equal(out.strategy!.avgPrice, 108); // the one open trade
});

test("TV-9 commission on a round trip: percent of each fill's value, and cash per order", () => {
  // [P] "Note that commission is applied on both entries and exits"; [S] percent 1 "applies a
  //     commission of 1% of the transaction size to each filled order"; [P] currency per order
  //     "imposes a commission on each order".
  // qty 10: entry bar 1 open 100, exit (strategy.close on bar 2) bar 3 open 110. Gross = 10 × 10 = 100.
  const rows: Ohlc[] = [[100, 101, 99, 100], [100, 101, 99, 100], [105, 106, 104, 105], [110, 111, 109, 110]];
  const body = `
if bar_index == 0
    strategy.entry("L", strategy.long)
if bar_index == 2
    strategy.close("L")`;
  // percent 0.1: entry 0.001 × 1000 = 1.00; exit 0.001 × 1100 = 1.10; total 2.10; net 97.90.
  const pct = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 10, commission_type = strategy.commission.percent, commission_value = 0.1)` + body, rows);
  assert.deepEqual(pct.trades.map((t) => [t.comm, t.pnl]), [[2.1, 97.9]]);
  // cash_per_order 3: one entry order + one exit order = 6; net 94.
  const cpo = run(`//@version=5
strategy("t", default_qty_type = strategy.fixed, default_qty_value = 10, commission_type = strategy.commission.cash_per_order, commission_value = 3)` + body, rows);
  assert.deepEqual(cpo.trades.map((t) => [t.comm, t.pnl]), [[6, 94]]);
  assert.equal(r6(cpo.out.strategy!.commissionPaid), 6);
});

test("TV-10 cash_per_order: one close_all order over two pyramided trades is ONE order (review L1)", () => {
  // [P] currency per order "imposes a commission on each order" — a commission per ORDER, not per
  //     trade row. Orders here: entry (bar 1), entry (bar 2), one strategy.close_all market order (bar 4)
  //     = 3 orders × 2 = 6 in total. (Doc reading; TradingView's split of that one exit commission
  //     between the two trade rows is not documented — only the total is asserted.)
  // Gross: entries @101 and @102, exit both @104 → 3 + 2 = 5. Net total = 5 − 6 = −1.
  const rows: Ohlc[] = Array.from({ length: 5 }, (_, i) => [100 + i, 100.5 + i, 99.5 + i, 100 + i] as Ohlc);
  const { out, trades } = run(`//@version=5
strategy("t", pyramiding = 2, default_qty_type = strategy.fixed, default_qty_value = 1,
     commission_type = strategy.commission.cash_per_order, commission_value = 2)
if bar_index <= 1
    strategy.entry("L", strategy.long)
if bar_index == 3
    strategy.close_all()`, rows);
  assert.equal(trades.length, 2);
  assert.equal(r6(out.strategy!.commissionPaid), 6);
  assert.equal(r6(trades.reduce((s, t) => s + t.pnl, 0)), -1);
});

test("TV-11 percent_of_equity sizes from equity including realised profit", () => {
  // [P] "position sizes will be calculated as a percentage of the available equity when the trade
  //     opens"; [S] percent_of_equity 2 = "2% of its available equity".
  // Fixture keeps each signal close equal to the next open, so which of the two prices converts
  // cash to quantity (undocumented) cannot change the answer.
  // initial 10 000, 50%: trade 1 = 5 000 / 100 = 50 units, entry bar 1 @100, exit bar 3 @110 → +500.
  // equity 10 500 → trade 2 = 5 250 / 125 = 42 units, entry bar 5 @125, exit bar 7 @130 → 42 × 5 = 210.
  const rows: Ohlc[] = [[100, 101, 99, 100], [100, 106, 99, 105], [105, 111, 104, 110], [110, 111, 109, 110],
    [115, 126, 114, 125], [125, 126, 124, 125], [128, 131, 127, 130], [130, 131, 129, 130]];
  const { trades } = run(`//@version=5
strategy("t", initial_capital = 10000, default_qty_type = strategy.percent_of_equity, default_qty_value = 50)
if bar_index == 0 or bar_index == 4
    strategy.entry("L", strategy.long)
if bar_index == 2 or bar_index == 6
    strategy.close("L")`, rows);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.entry, t.qty, t.exit, t.pnl]), [[1, 100, 50, 110, 500], [5, 125, 42, 130, 210]]);
});

test("TV-12 an exit placed for a still-pending entry waits for that entry, even if the position goes flat first (review M1)", () => {
  // [R3] strategy.exit: "If an entry order was not filled, but an exit order is generated, the exit
  //      order will wait till entry order is filled and then the exit order is placed."
  // [S] only a strategy.exit WITHOUT from_entry "ceases to create new exit orders only after the
  //     position fully closes" — this one names "B".
  // pyramiding 2. bar 0: entry A (market) → bar 1 @100. bar 1: buy limit B @90, exit XB from B
  //   (limit 100), close A. bar 2 open 100: A closes (flat). bar 3 low 89 → B fills @90.
  //   bar 4 high 101 → XB fills @100. B: P/L = 10.
  const { trades } = run(`//@version=5
strategy("t", pyramiding = 2, default_qty_type = strategy.fixed, default_qty_value = 1)
if bar_index == 0
    strategy.entry("A", strategy.long)
if bar_index == 1
    strategy.entry("B", strategy.long, limit = 90)
    strategy.exit("XB", "B", limit = 100)
    strategy.close("A")`,
  [[100, 101, 99, 100], [100, 101, 99, 100], [100, 101, 95, 96], [92, 93, 89, 91], [95, 101, 94, 99], [99, 100, 98, 99]]);
  assert.deepEqual(trades.map((t) => [t.entryBar, t.entry, t.exitBar, t.exit, t.id]),
    [[1, 100, 2, 100, "A"], [3, 90, 4, 100, "XB"]]);
});

test("TV-13 and/or: v6 is lazy, v5 evaluates both operands (side-effecting right operand)", () => {
  // [V6] "The `and` and `or` conditions are now evaluated lazily rather than strictly"; v6 "stops
  //      evaluating once it determines the overall condition's result"; in v5 every bool expression
  //      except `?:` is evaluated strictly (both operands run).
  // f() pushes onto a global var array (Pine forbids assigning a global inside a function, but
  // mutating a referenced array is allowed). Per bar: `false and f()` + `true or f()` → v6: 0 calls,
  // v5: 2 calls. `true and f()` always runs f in both → +1. After 3 bars: v6 = 3, v5 = 9.
  const src = (v: number) => `//@version=${v}
indicator("t")
var calls = array.new_int()
f() =>
    array.push(calls, 1)
    true
a = false and f()
b = true or f()
c = true and f()
plot(array.size(calls), "n")`;
  const rows: Ohlc[] = [[100, 101, 99, 100], [100, 101, 99, 100], [100, 101, 99, 100]];
  const b = bars(rows);
  const n = (v: number) => new PineInterpreter(src(v)).run({ bars: b, startIdx: 0, endIdx: 2 }).plots.find((p) => p.title === "n")!.data;
  assert.deepEqual(n(6), [1, 2, 3]);
  assert.deepEqual(n(5), [3, 6, 9]);
});
