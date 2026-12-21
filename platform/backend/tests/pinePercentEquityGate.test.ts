/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * REVIEW-PINEXS-01 MED-2 / LOW-3 (from the reviewer's repro): a search scores
 * a percent-of-equity run's windows proportionally only where that is exact;
 * otherwise the parts are not scored, in words.
 *
 * Original repro note: proportional window rebasing is exact only when every
 * amount scales with equity. Fixture = the lane's pinePercentEquitySegments
 * cycles. For each variant the out-of-sample window (opens flat) is compared
 * with the same strategy started fresh at that window with the starting capital.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { executePine } from "../src/pine/runner.worker";

const H = 3_600_000;
const BASE = 30 * H * 16_000;
const A = [10, -5, 8, 4, -6, 12, 6, -4, 10, 5];
const N = 30 * A.length;
function closeAt(i: number): number {
  const c = Math.floor(i / 30), m = i % 30, a = A[c]!;
  if (m <= 5) return 100;
  if (m <= 15) return 100 + (a * (m - 5)) / 10;
  return 100 + (a * (29 - m)) / 14;
}
function bars(): any {
  const b: any = { symbol: "TESTUSD", interval: "1h", time: [], open: [], high: [], low: [], close: [], volume: [], closeTime: [], length: N };
  for (let i = 0; i < N; i++) {
    const close = closeAt(i), open = i === 0 ? close : closeAt(i - 1);
    b.time.push(BASE + i * H); b.closeTime.push(BASE + (i + 1) * H - 1);
    b.open.push(open); b.close.push(close); b.high.push(Math.max(open, close)); b.low.push(Math.min(open, close)); b.volume.push(1);
  }
  return b;
}
const src = (decl: string, entryQty = "") => `//@version=5
strategy("pct cycles", initial_capital=1000, default_qty_type=strategy.percent_of_equity, default_qty_value=50, slippage=0, ${decl})
m = math.round(time / 3600000) % 30
if m == 5
    strategy.entry("L", strategy.long${entryQty})
if m == 15
    strategy.close("L")
`;
function run(source: string, startIdx: number, endIdx: number, segments = true): any {
  const out: any = executePine({
    source, bars: bars(), startIdx, endIdx, timeBudgetMs: 10_000,
    broker: { initialCapital: 1000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 1000, qtyPctEquity: 0 },
    ...(segments ? { segments: { holdoutFraction: 0.25, minHoldoutBars: 0 } } : {}),
  } as any);
  assert.equal(out.kind, "ok", JSON.stringify(out).slice(0, 400));
  return out.run;
}
function compare(source: string) {
  const r = run(source, 0, N - 1);
  assert.equal(r.segments.available, true, r.segments.reason);
  const oos = r.segments.split.outOfSample;
  const from = bars().time.findIndex((t: number) => t >= oos.startMs);
  let to = from;
  while (to + 1 < N && BASE + (to + 1) * H < oos.endMs) to++;
  const fresh = run(source, from, to, false);
  return { window: r.segments.outOfSample.netProfit, fresh: fresh.metrics.netProfit, rebase: r.segments.rebase,
    priorEquityApprox: r.segments.outOfSample };
}
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

test("control: percent commission 0.1% — window == fresh start (scale-invariant)", () => {
  const c = compare(src("commission_type=strategy.commission.percent, commission_value=0.1"));
  assert.equal(c.rebase, "proportional");
  assert.ok(near(c.window, c.fresh), `${c.window} vs ${c.fresh}`);
});

test("cash_per_order 1.5 (the built-in Supertrend example's fee) — not scaled: the parts are not scored, in words", () => {
  const r = run(src("commission_type=strategy.commission.cash_per_order, commission_value=1.5"), 0, N - 1);
  assert.equal(r.segments.available, false);
  assert.match(r.segments.reason, /pays a cash commission \(per order\), which does not scale with the account/);
});

test("percent_of_equity default but entries with explicit qty=5 — not scaled: the parts are not scored, in words", () => {
  const r = run(src("commission_value=0", ", qty = 5"), 0, N - 1);
  assert.equal(r.segments.available, false);
  assert.match(r.segments.reason, /\d+ of its orders stated their own quantity \(qty=\)/);
});

test("a zero cash commission scales (nothing to pay): proportional, and exact", () => {
  const c = compare(src("commission_type=strategy.commission.cash_per_order, commission_value=0"));
  assert.equal(c.rebase, "proportional");
  assert.ok(near(c.window, c.fresh), `${c.window} vs ${c.fresh}`);
});

// Review LOW-7: percent-sized entries partly closed by a FIXED quantity do not scale either.
const partial = (sell: string) => `//@version=5
strategy("pct partial", initial_capital=1000, default_qty_type=strategy.percent_of_equity, default_qty_value=50, slippage=0, commission_value=0)
m = math.round(time / 3600000) % 30
if m == 5
    strategy.entry("L", strategy.long)
if m == 10
    ${sell}
if m == 15
    strategy.close("L")
`;
for (const sell of ['strategy.close("L", qty = 1)', 'strategy.exit("X", "L", qty = 1, limit = close * 0.5, stop = close * 0.5)',
  'strategy.order("S", strategy.short, qty = 1)']) {
  test(`percent entries partly closed by a fixed qty (${sell.split("(")[0]}) — not scaled: the parts are not scored, in words`, () => {
    const r = run(partial(sell), 0, N - 1);
    assert.ok(r.trades.some((t: { qty: number }) => Math.abs(t.qty - 1) < 1e-9), "a 1-unit partial close happened");
    assert.equal(r.segments.available, false);
    assert.match(r.segments.reason, /\d+ of its orders stated their own quantity \(qty=\)/);
  });
}

test("a fixed qty that closes the WHOLE percent-sized position still scales: proportional", () => {
  const r = run(partial('strategy.close("L", qty = 1e9)'), 0, N - 1);
  assert.equal(r.segments.available, true, r.segments.reason);
  assert.equal(r.segments.rebase, "proportional");
});
