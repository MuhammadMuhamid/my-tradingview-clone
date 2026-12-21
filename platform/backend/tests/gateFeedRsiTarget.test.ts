/**
 * R25 gatefix: the feed the runner builds for a gate on ANOTHER timeframe
 * must resolve "RSI vs its EMA" against the EMA it names.
 *
 * The main feed's `rsi` resolver delegates its "sma"/"ema" targets to
 * `rsiMa`, so the target picks the average. The gate feed's copy used to
 * smooth with an SMA for every non-"level" target, so an "ema" target read
 * on a higher timeframe was silently an SMA — a different rule that still
 * looked right. `gateFeed` is private; it is reached directly here because
 * it is a pure function of its bars (no DB, no network).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyBaseLogger } from "fastify";
import { MaAlertRunner } from "../src/engine/maAlertRunner";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";
import type { FeedSample } from "../src/alerts/alertPlan";
import { ema, rsi, sma } from "../src/ta/core";

const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as FastifyBaseLogger;
const H = INTERVAL_MS["4h"];

/** A wandering close series, so the RSI's SMA and EMA are measurably apart. */
function bars(count = 120): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + 10 * Math.sin(i / 5) + 4 * Math.sin(i / 1.7) + i * 0.05;
    return {
      symbol: "BTCUSDT", interval: "4h" as Interval, openTime: i * H, closeTime: (i + 1) * H - 1,
      open: close, high: close + 1, low: close - 1, close, volume: 1,
    };
  });
}

type GateFeedFn = (symbol: string, interval: Interval, bars: Candle[]) => FeedSample | undefined;

function gateFeed(series: Candle[]): FeedSample {
  const runner = new MaAlertRunner(log, { registry: null });
  const fn = (runner as unknown as { gateFeed: GateFeedFn }).gateFeed.bind(runner);
  const feed = fn("BTCUSDT", "4h", series);
  assert.ok(feed, "the gate feed resolves for a full history");
  return feed;
}

const LEN = 14, MA_LEN = 9;

test("a gate feed's RSI-vs-EMA target is measured against the EMA it names", () => {
  const series = bars();
  const closes = series.map((b) => b.close);
  const r = rsi(closes, LEN);
  const expectedEma = ema(r, MA_LEN).at(-1)!;
  const sameBarSma = sma(r, MA_LEN).at(-1)!;
  // Precondition: the fixture really separates the two averages.
  assert.ok(Math.abs(expectedEma - sameBarSma) > 1e-6, "fixture must separate SMA from EMA");

  const feed = gateFeed(series);
  const got = feed.rsi?.(LEN, "ema", 50, MA_LEN);
  assert.ok(got, "the ema target resolves");
  assert.equal(got.value, r.at(-1));
  assert.equal(got.reference, expectedEma);
  assert.notEqual(got.reference, sameBarSma);
});

test("a gate feed's rsi and rsiMa agree, so a target and a gate share one line", () => {
  const feed = gateFeed(bars());
  for (const target of ["sma", "ema"] as const) {
    assert.deepEqual(feed.rsi?.(LEN, target, 50, MA_LEN), feed.rsiMa?.(LEN, target, MA_LEN), target);
  }
  // "level" is unchanged: the reading against the level it was given.
  const level = feed.rsi?.(LEN, "level", 55, MA_LEN);
  assert.equal(level?.reference, 55);
});
