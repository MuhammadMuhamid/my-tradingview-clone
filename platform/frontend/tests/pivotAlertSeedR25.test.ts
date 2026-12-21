/**
 * R25 COMPAT review (MAJOR): a pivot alert starts on the levels the chart's
 * Pivot Points Standard draws.
 *
 * The study now defaults to Traditional / Auto (TradingView's and the owner's
 * reference script's defaults). The alert path defaulted to Fibonacci / Daily,
 * so a default alert watched R1/S1 levels the chart never drew. Alerts can
 * read Daily, 12h, 6h and 4h periods only; "Auto" above 15 minutes draws
 * Weekly and from 1D up Monthly, which an alert cannot watch — the seed says
 * so in words rather than silently watching Daily.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PIVOT_ALERT_TYPE, PIVOT_ANCHORS, PIVOT_TYPES, pivotAlertSeed } from "../lib/alertEditing";
import { defaultParams } from "../lib/native/registry";
import { pivotPointsStudy } from "../lib/native/levels";
import { searchStudies } from "../lib/native/catalog";

const M = 60_000;

test("the alert's default type is the study's default type, listed first", () => {
  assert.equal(DEFAULT_PIVOT_ALERT_TYPE, defaultParams(pivotPointsStudy).type);
  assert.equal(PIVOT_TYPES[0], "Traditional");
});

test("no study on the chart: the study's defaults, read on this chart", () => {
  // ≤ 15 minutes: Auto draws Daily pivots, which an alert can watch — no notice.
  assert.deepEqual(pivotAlertSeed(null, 15 * M), { pivotType: "Traditional", anchor: "1d", notice: null });
  // 4h: Auto draws Weekly; the alert watches Daily and SAYS so.
  const h4 = pivotAlertSeed(null, 240 * M);
  assert.equal(h4.pivotType, "Traditional");
  assert.equal(h4.anchor, "1d");
  assert.match(h4.notice ?? "", /Weekly pivots/);
  assert.match(h4.notice ?? "", /watches Daily levels/);
  // 1D: Auto draws Monthly.
  assert.match(pivotAlertSeed(null, 1440 * M).notice ?? "", /Monthly pivots/);
});

test("a study on the chart: its type is copied and the period it draws is used when alerts can read it", () => {
  assert.deepEqual(pivotAlertSeed({ type: "Fibonacci", anchor: "1d" }, 240 * M),
    { pivotType: "Fibonacci", anchor: "1d", notice: null });
  assert.deepEqual(pivotAlertSeed({ type: "Camarilla", anchor: "auto" }, 5 * M),
    { pivotType: "Camarilla", anchor: "1d", notice: null });
  const weekly = pivotAlertSeed({ type: "Woodie", anchor: "1w" }, 60 * M);
  assert.equal(weekly.pivotType, "Woodie");
  assert.equal(weekly.anchor, "1d");
  assert.match(weekly.notice ?? "", /on this chart draws Weekly pivots\. /);
});

test("a corrupt stored type falls back to the default rather than reaching the server", () => {
  assert.equal(pivotAlertSeed({ type: "DeMark", anchor: 7 }, 5 * M).pivotType, "Traditional");
});

test("every anchor the seed can produce is one the alert form offers", () => {
  for (const ms of [M, 5 * M, 15 * M, 60 * M, 240 * M, 1440 * M]) {
    for (const anchor of ["auto", "1d", "1w", "1M", "3M", "12M"]) {
      const seed = pivotAlertSeed({ type: "Traditional", anchor }, ms);
      assert.ok(PIVOT_ANCHORS.some((a) => a.id === seed.anchor), `${anchor} @ ${ms}`);
    }
  }
});

test("renamed studies are still found by their old names (review MINOR)", () => {
  const ids = (q: string) => searchStudies(q).map((d) => d.id);
  assert.ok(ids("Bollinger Band Width").includes("bbwidth"));
  assert.ok(ids("Accumulation / Distribution").includes("ad"));
  assert.ok(ids("On-Balance Volume").includes("obv"));
  assert.ok(ids("Envelopes").includes("envelopes"));
  assert.ok(ids("Bollinger %B").includes("bbpercent"));
  assert.ok(ids("Auto fib retracement").includes("auto_fib"));
});
