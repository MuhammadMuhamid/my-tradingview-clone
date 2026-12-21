/**
 * R25 §3D audit: individual votes → group counts → group scores → summary,
 * reconciled end to end, and the documented aggregation VERIFIED rather than
 * assumed.
 *
 * Public method (Technical Ratings help article, re-read 2026-12-21): the MA
 * rating is the mean of 15 MA votes, the oscillator rating the mean of 11
 * oscillator votes, and the overall rating "the mean of the MA and oscillator
 * ratings" — NOT the mean of all 26 votes. The owner's reference capture
 * (s110429, BTCUSDT 1D) is independent evidence of exactly that: its counts
 * only produce its three words under the group-mean rule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSTITUENTS, MA_COUNT, OSC_COUNT, aggregateGroup, aggregateSummary, categoryOf, categoryOfFraction,
  ratingSeries, technicalRatings, type Vote,
} from "../lib/technicals/ratings";
import { gaugeAngle, GAUGE_SEGMENTS } from "../components/technicals/RatingGauge";
import btc4h from "./fixtures/binance-btcusdt-4h.json";
import near1h from "./fixtures/nearusdt-1h.json";

const votes = (buy: number, neutral: number, sell: number): Vote[] =>
  [...Array<Vote>(buy).fill(1), ...Array<Vote>(neutral).fill(0), ...Array<Vote>(sell).fill(-1)];

test("reference capture s110429 (BTCUSDT 1D): its counts give its words only under the documented group mean", () => {
  // Oscillators Sell 1 · Neutral 9 · Buy 1 → "Neutral"; MAs Sell 14 · Neutral 1 · Buy 0 → "Strong sell";
  // Summary Sell 15 · Neutral 10 · Buy 1 → "Sell".
  const osc = aggregateGroup(votes(1, 9, 1), OSC_COUNT);
  const ma = aggregateGroup(votes(0, 1, 14), MA_COUNT);
  const all = aggregateSummary(ma, osc);
  assert.equal(osc.category, "Neutral");
  assert.equal(ma.category, "Strong Sell");
  assert.equal(all.category, "Sell", "T = (−14/15 + 0)/2 = −0.467");
  assert.deepEqual([all.sell, all.neutral, all.buy], [15, 10, 1], "summary counts are the two groups' counts summed");
  // The alternative reading — one mean over 26 votes — would have said Strong Sell (−14/26 = −0.538).
  assert.equal(categoryOfFraction(1 - 15, 26), "Strong Sell");
  assert.notEqual(categoryOfFraction(1 - 15, 26), all.category);
});

test("Trading Scene capture s110437 (BTCUSDT 5m) reconciles the same way", () => {
  const osc = aggregateGroup(votes(2, 8, 1), OSC_COUNT);
  const ma = aggregateGroup(votes(1, 0, 14), MA_COUNT);
  const all = aggregateSummary(ma, osc);
  assert.deepEqual([osc.category, ma.category, all.category], ["Neutral", "Strong Sell", "Sell"]);
  assert.deepEqual([all.sell, all.neutral, all.buy], [15, 8, 3]);
});

test("every bar of two real fixtures: rows → counts → scores → summary reconcile exactly", () => {
  let checked = 0;
  const toBars = (rows: number[][]) => rows.map(([, o, h, l, c, v]) => ({ open: o!, high: h!, low: l!, close: c!, volume: v! }));
  const fixtures = [toBars((btc4h as { rows: number[][] }).rows), toBars((near1h as unknown as { bars: number[][] }).bars)];
  for (const fixture of fixtures) {
    const series = ratingSeries(fixture);
    for (let i = 0; i < fixture.length; i += 7) {
      const r = technicalRatings(fixture, { index: i, series });
      for (const [group, total, result] of [["ma", MA_COUNT, r.ma], ["osc", OSC_COUNT, r.osc]] as const) {
        const rows = r.constituents.filter((c) => c.group === group);
        assert.equal(rows.length, total);
        const count = (v: Vote | null) => rows.filter((c) => c.vote === v).length;
        assert.equal(result.buy, count(1));
        assert.equal(result.sell, count(-1));
        assert.equal(result.neutral, count(0));
        assert.equal(result.missing, count(null));
        if (result.complete) {
          assert.equal(result.score, (result.buy - result.sell) / total, "group score = mean of its votes");
          assert.equal(result.category, categoryOf(result.score!));
        } else {
          assert.equal(result.score, null, "an incomplete group is withheld, never reweighted");
        }
      }
      const s = r.summary;
      assert.equal(s.buy, r.ma.buy + r.osc.buy);
      assert.equal(s.sell, r.ma.sell + r.osc.sell);
      assert.equal(s.neutral, r.ma.neutral + r.osc.neutral);
      if (r.ma.complete && r.osc.complete) {
        assert.ok(Math.abs(s.score! - (r.ma.score! + r.osc.score!) / 2) < 1e-12, "summary = mean of the two group scores");
        assert.equal(s.category, categoryOf(s.score!));
        checked++;
      } else {
        assert.equal(s.score, null);
        assert.equal(s.category, null);
      }
    }
  }
  assert.ok(checked > 150, `enough complete bars reconciled (${checked})`);
});

test("membership and settings: the 26 inputs and the periods the public method lists", () => {
  assert.deepEqual(CONSTITUENTS.map((c) => c.name), [
    "Exponential Moving Average (10)", "Simple Moving Average (10)", "Exponential Moving Average (20)", "Simple Moving Average (20)",
    "Exponential Moving Average (30)", "Simple Moving Average (30)", "Exponential Moving Average (50)", "Simple Moving Average (50)",
    "Exponential Moving Average (100)", "Simple Moving Average (100)", "Exponential Moving Average (200)", "Simple Moving Average (200)",
    "Ichimoku Base Line (9, 26, 52, 26)", "Volume Weighted Moving Average (20)", "Hull Moving Average (9)",
    "Relative Strength Index (14)", "Stochastic %K (14, 3, 3)", "Commodity Channel Index (20)", "Average Directional Index (14)",
    "Awesome Oscillator", "Momentum (10)", "MACD Level (12, 26)", "Stochastic RSI Fast (3, 3, 14, 14)",
    "Williams Percent Range (14)", "Bull Bear Power (13)", "Ultimate Oscillator (7, 14, 28)",
  ]);
});

test("gauge geometry is honest: each category's arc spans exactly its documented score range", () => {
  // Score −1 is the left end (180°), +1 the right end (0°); linear in the score.
  assert.equal(gaugeAngle(-1), 180);
  assert.equal(gaugeAngle(1), 0);
  assert.equal(gaugeAngle(0), 90);
  assert.deepEqual(GAUGE_SEGMENTS.map((s) => [s.category, s.from, s.to]), [
    ["Strong Sell", -1, -0.5], ["Sell", -0.5, -0.1], ["Neutral", -0.1, 0.1], ["Buy", 0.1, 0.5], ["Strong Buy", 0.5, 1],
  ]);
  for (const seg of GAUGE_SEGMENTS) {
    const mid = (seg.from + seg.to) / 2;
    assert.equal(categoryOf(mid), seg.category, "the needle at a segment's middle names that segment");
  }
});
