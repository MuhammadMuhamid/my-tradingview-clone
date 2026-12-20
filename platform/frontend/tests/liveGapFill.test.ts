import test from "node:test";
import assert from "node:assert/strict";
import { fillGapInto, heldWindow, liveGapSlots, mergeLiveBarsInto } from "../lib/useCandleHistory";
import type { Candle } from "../lib/types";
import type { Resolution } from "../lib/resolution";

const BYBIT = "instrument:v1:BYBIT:spot:BTC:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const candle = (symbol: string, openTime: number, close: number, interval: Resolution = "1m"): Candle => ({
  symbol, interval, openTime, closeTime: openTime + 59_999, open: close, high: close, low: close, close, volume: 1,
});
const ds = (symbol: string) => ({ symbol, interval: "1m" as Resolution, bars: 10 });

test("R24: a live bar one slot past the tail is a one-slot hole on a 24/7 market", () => {
  const held = heldWindow([candle(BYBIT, 60_000, 1), candle(BYBIT, 120_000, 2)], ds(BYBIT), 200_000);
  assert.equal(liveGapSlots(held, candle(BYBIT, 180_000, 3)), 0, "contiguous");
  assert.equal(liveGapSlots(held, candle(BYBIT, 240_000, 3)), 1, "180 000 is missing");
  assert.equal(liveGapSlots(held, candle(BYBIT, 120_000, 3)), 0, "same slot is an update, not a gap");
});

test("R24: a session market's closure is not a hole", () => {
  const held = heldWindow([candle(AAPL, 60_000, 1)], ds(AAPL), 200_000);
  assert.equal(liveGapSlots(held, candle(AAPL, 60_000 * 900, 3)), 0);
});

test("R24: the provider's bars fill only the missing slot; a live bar is never overwritten; nothing is synthesised", () => {
  let held = heldWindow([candle(BYBIT, 60_000, 1), candle(BYBIT, 120_000, 2)], ds(BYBIT), 250_000);
  held = mergeLiveBarsInto(held, null, candle(BYBIT, 240_000, 4));
  assert.deepEqual(held.candles.map((c) => c.openTime), [60_000, 120_000, 240_000], "the live bar still moves the chart");
  const rest = [candle(BYBIT, 120_000, 99), candle(BYBIT, 180_000, 3), candle(BYBIT, 240_000, 98)];
  const filled = fillGapInto(held, rest);
  assert.deepEqual(filled.candles.map((c) => c.openTime), [60_000, 120_000, 180_000, 240_000]);
  assert.equal(filled.candles[1]!.close, 2, "a held bar is not replaced by the REST read");
  assert.equal(filled.candles[3]!.close, 4, "the live bar is not replaced by an older REST read");
  assert.equal(fillGapInto(held, []), held, "no provider bars: nothing is invented");
  assert.equal(fillGapInto(held, [candle("instrument:v1:OKX:spot:BTC:USDT:USDT:spot", 180_000, 3)]), held,
    "another dataset's bar never fills this window");
});
