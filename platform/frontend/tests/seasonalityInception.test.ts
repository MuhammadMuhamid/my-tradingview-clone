/**
 * R25 review A2-3: the bounded first window's first bar is not the listing's inception. Seasonality
 * pages back until the provider returns nothing (inception proven), or says the read was bounded.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { api } from "../lib/api";
import { pageToInception } from "../components/analysis/SeasonalityView";
import type { Candle } from "../lib/types";

const DAY = 86_400_000;
const bar = (t: number): Candle => ({ openTime: t, closeTime: t + DAY - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 } as Candle);
const SYM = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

async function withRange<T>(all: Candle[], run: (calls: number[]) => Promise<T>): Promise<T> {
  const calls: number[] = [];
  const original = api.candlesRange;
  (api as { candlesRange: unknown }).candlesRange = async (_s: string, _i: string, from: number, to: number, limit: number) => {
    calls.push(from);
    return all.filter((c) => c.openTime >= from && c.openTime <= to).slice(-limit);
  };
  try { return await run(calls); } finally { (api as { candlesRange: unknown }).candlesRange = original; }
}

test("pages back to the provider's first bar and proves it with an empty read", async () => {
  const t0 = Date.parse("2026-12-20T00:00:00Z");
  const all = Array.from({ length: 4175 }, (_, i) => bar(t0 - (4174 - i) * DAY)); // from 2015-07-20
  const window = all.slice(-3700);
  await withRange(all, async (calls) => {
    const out = await pageToInception(SYM, window, undefined, new AbortController().signal);
    assert.equal(out.inception, true);
    assert.equal(out.bars.length, all.length, "the 475 older bars join; nothing invented");
    assert.equal(out.bars[0]!.openTime, all[0]!.openTime);
    for (let i = 1; i < out.bars.length; i++) assert.ok(out.bars[i]!.openTime > out.bars[i - 1]!.openTime);
    assert.equal(calls.length, 2, "one read that found bars, one that came back empty");
  });
});

test("a history longer than the paging bound is NOT called inception", async () => {
  const t0 = Date.parse("2026-12-20T00:00:00Z");
  const all = Array.from({ length: 20_000 }, (_, i) => bar(t0 - (19_999 - i) * DAY));
  await withRange(all, async () => {
    const out = await pageToInception(SYM, all.slice(-3700), undefined, new AbortController().signal);
    assert.equal(out.inception, false);
    assert.ok(out.bars.length < all.length);
  });
});
