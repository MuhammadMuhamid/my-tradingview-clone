/**
 * R24: Technicals on a session market reaches the bar depth the method needs
 * by paging OLDER real bars (the server answers a count as a calendar window),
 * contiguously, never filling anything; 24/7 markets are untouched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../lib/api";
import { reachDepth } from "../lib/useTechnicals";
import type { Candle } from "../lib/types";

const STEP = 15 * 60_000;
const bar = (t: number): Candle => ({ openTime: t, closeTime: t + STEP - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 } as Candle);
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

test("pages older ranges until the window is deep enough, newest-first contiguous, bounded reads", async () => {
  // The provider holds 600 bars ending at t0; the first window returned only the newest 180.
  const t0 = 1_800_000_000_000;
  const all = Array.from({ length: 600 }, (_, i) => bar(t0 - (599 - i) * STEP));
  const calls: Array<{ from: number; to: number; limit: number }> = [];
  const original = api.candlesRange;
  (api as { candlesRange: unknown }).candlesRange = async (_s: string, _i: string, from: number, to: number, limit: number) => {
    calls.push({ from, to, limit });
    return all.filter((c) => c.openTime >= from && c.openTime <= to).slice(-limit);
  };
  try {
    const out = await reachDepth(AAPL, "15m", 1000, all.slice(-180), new AbortController().signal);
    assert.equal(out.length, 600, "everything the series has, nothing invented");
    for (let i = 1; i < out.length; i++) assert.equal(out[i]!.openTime - out[i - 1]!.openTime, STEP, "contiguous, ordered");
    assert.ok(calls.length <= 3 && calls.every((c) => c.limit <= 820), "at most three bounded reads");
    const deep = await reachDepth(AAPL, "15m", 300, all.slice(-180), new AbortController().signal);
    assert.equal(deep.length, 300, "stops at the depth asked for");
    calls.length = 0;
    const crypto = await reachDepth("instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot", "15m", 1000, all.slice(-180), new AbortController().signal);
    assert.equal(crypto.length, 180);
    assert.equal(calls.length, 0, "a 24/7 market's count is a count: no paging");
  } finally {
    (api as { candlesRange: unknown }).candlesRange = original;
  }
});
