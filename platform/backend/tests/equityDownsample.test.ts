/**
 * R20-03A: the stored equity curve keeps the run's extremes. The old every-Nth
 * thinning dropped a one-bar trough, so the drawn drawdown understated the
 * run's own maximum drawdown.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { downsampleEquity } from "../src/engine/metrics";
import type { EquityPoint } from "../src/types/backtest";

function curve(n: number, trough: number, peak: number): EquityPoint[] {
  let max = 0;
  return Array.from({ length: n }, (_, i) => {
    const equity = i === trough ? 6_000 : i === peak ? 14_000 : 10_000 + (i % 7);
    max = Math.max(max, equity);
    return { t: 1_700_000_000_000 + i * 60_000, equity, low: equity - 1, drawdownPct: ((max - (equity - 1)) / max) * 100 };
  });
}

test("a one-bar trough and peak survive downsampling; time order kept; within the point budget", () => {
  const full = curve(50_000, 31_337, 12_345);
  const out = downsampleEquity(full, 2000);
  assert.ok(out.length <= 2000, `${out.length} points`);
  assert.ok(out.some((p) => p.equity === 6_000), "the trough was dropped");
  assert.ok(out.some((p) => p.equity === 14_000), "the peak was dropped");
  assert.equal(Math.max(...out.map((p) => p.drawdownPct)), Math.max(...full.map((p) => p.drawdownPct)));
  assert.equal(out[0], full[0]);
  assert.equal(out.at(-1), full.at(-1));
  for (let i = 1; i < out.length; i++) assert.ok(out[i]!.t > out[i - 1]!.t);
});

test("a short curve is returned unchanged", () => {
  const full = curve(1500, 10, 20);
  assert.equal(downsampleEquity(full, 2000), full);
});
