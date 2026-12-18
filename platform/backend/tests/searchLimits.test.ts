/**
 * OWNER17:CMP-04 — the one resolver for each account tier's search/backtest
 * limits. Pure: an injected environment and machine, no database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ABSOLUTE_MAX_COMBINATIONS, ENV_SUFFIX, TODAY, TODAY_QUEUED_COMBINATIONS, ceilingsFor, envName, limitSource, limitsFor, resolveSearchLimits,
  type Machine, type SearchLimits,
} from "../src/optimizer/searchLimits";
import {
  MAX_BARS_PER_RUN, MAX_BUDGET, MAX_FEED_BARS_PER_RUN, MAX_QUEUED_SEARCH_COMBINATIONS, MAX_TOTAL_BARS,
  MAX_TOTAL_FEED_BARS, MAX_VALUES_PER_PARAM, MAX_VARIED, variedProblem,
} from "../src/optimizer/gridSearch";

/** This machine as measured when written: 2 lanes, 2048 MB native heap, ~4 GB API heap. */
const BIG: Machine = { lanes: 2, nativeHeapMb: 2048, apiHeapBytes: 4192 * 1024 * 1024 };
/** A small one: 1 lane, 256 MB heap, a 512 MB API heap. */
const SMALL: Machine = { lanes: 1, nativeHeapMb: 256, apiHeapBytes: 512 * 1024 * 1024 };

test("unset, both tiers are exactly today's limits (fail closed)", () => {
  assert.deepEqual(TODAY, {
    combinations: MAX_BUDGET, variedSettings: MAX_VARIED, valuesPerSetting: MAX_VALUES_PER_PARAM,
    barsPerSetting: MAX_BARS_PER_RUN, totalBars: MAX_TOTAL_BARS, candlesPerSetting: MAX_FEED_BARS_PER_RUN,
    totalCandles: MAX_TOTAL_FEED_BARS, batchMarkets: 20,
  });
  assert.equal(TODAY.combinations, 200);
  assert.equal(TODAY.barsPerSetting, 100_000);
  assert.equal(TODAY.totalBars, 4_000_000);
  assert.equal(TODAY.candlesPerSetting, 300_000);
  assert.equal(TODAY.totalCandles, 12_000_000);
  for (const machine of [BIG, SMALL]) {
    const r = resolveSearchLimits({}, machine);
    assert.deepEqual(r.admin, TODAY);
    assert.deepEqual(r.user, TODAY);
    assert.equal(r.queuedCombinations, TODAY_QUEUED_COMBINATIONS);
    assert.equal(r.queuedCombinations, MAX_QUEUED_SEARCH_COMBINATIONS);
    assert.deepEqual(r.notes, []);
  }
  // The running process (tests set none of these): the same.
  assert.deepEqual(limitsFor("admin"), TODAY);
  assert.deepEqual(limitsFor("user"), TODAY);
});

test("the owner raises the admin tier and, separately, the user tier", () => {
  const r = resolveSearchLimits({
    SEARCH_ADMIN_MAX_COMBINATIONS: "1500", SEARCH_ADMIN_MAX_CANDLES_PER_SETTING: "600000",
    SEARCH_ADMIN_MAX_VARIED_SETTINGS: "5",
    SEARCH_USER_MAX_COMBINATIONS: "500", SEARCH_USER_MAX_BATCH_MARKETS: "40",
  }, BIG);
  assert.equal(r.admin.combinations, 1500);
  assert.equal(r.admin.candlesPerSetting, 600_000);
  assert.equal(r.admin.variedSettings, 5);
  assert.equal(r.admin.batchMarkets, 20, "a limit not set keeps today's value");
  assert.equal(r.user.combinations, 500);
  assert.equal(r.user.batchMarkets, 40);
  assert.equal(r.user.candlesPerSetting, 300_000, "the admin's setting does not reach standard accounts");
  assert.equal(r.user.variedSettings, 4);
  assert.equal(r.queuedCombinations, 1500, "the queue fits the largest permitted search");
  assert.equal(limitsFor("admin", undefined, r).combinations, 1500);
  assert.equal(limitsFor("user", undefined, r).combinations, 500);
  // An unknown role is never the administrator.
  assert.equal(limitsFor("owner" as never, undefined, r).combinations, 500);
  // A tier may also be tightened.
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_COMBINATIONS: "25" }, BIG).user.combinations, 25);
  // Every name is documented in .env.example.
  assert.equal(envName("user", "totalCandles"), "SEARCH_USER_MAX_TOTAL_CANDLES");
  assert.equal(Object.keys(ENV_SUFFIX).length, Object.keys(TODAY).length);
});

test("NaN, text, zero, negative and empty values fall back to the default and are reported", () => {
  for (const bad of ["abc", "NaN", "0", "-5", "-0.5", "Infinity", "200abc", "  "]) {
    const r = resolveSearchLimits({ SEARCH_USER_MAX_COMBINATIONS: bad, SEARCH_ADMIN_MAX_TOTAL_BARS: bad }, BIG);
    assert.equal(r.user.combinations, 200, bad);
    assert.equal(r.admin.totalBars, 4_000_000, bad);
    if (bad.trim() !== "") assert.equal(r.notes.length, 2, `${bad}: ${r.notes.join(" | ")}`);
  }
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_COMBINATIONS: "250.9" }, BIG).user.combinations, 250, "whole numbers");
  const q = resolveSearchLimits({ SEARCH_MAX_QUEUED_COMBINATIONS: "-1" }, BIG);
  assert.equal(q.queuedCombinations, 400);
});

test("every value is clamped to a ceiling derived from the machine; nothing is unbounded", () => {
  const huge = Object.fromEntries((["admin", "user"] as const).flatMap((role) =>
    (Object.keys(TODAY) as (keyof SearchLimits)[]).map((k) => [envName(role, k), "1e15"])));
  for (const machine of [BIG, SMALL]) {
    const c = ceilingsFor(machine);
    const r = resolveSearchLimits({ ...huge, SEARCH_MAX_QUEUED_COMBINATIONS: "1e15" }, machine);
    assert.deepEqual(r.admin, r.user);
    for (const k of Object.keys(TODAY) as (keyof SearchLimits)[]) {
      assert.equal(r.admin[k], c[k], k);
      assert.ok(Number.isSafeInteger(c[k]) && c[k] >= TODAY[k], `${k} ceiling never below today's`);
    }
    assert.equal(r.queuedCombinations, c.queuedCombinations);
    assert.ok(r.notes.some((n) => /above this machine's ceiling/.test(n)));
    // A grid at the ceilings is still a safe integer.
    assert.ok(Number.isSafeInteger(c.valuesPerSetting ** c.variedSettings));
  }
  const big = ceilingsFor(BIG);
  // 1,000 settings per lane; memory: min(2048 MB / 2 / 56 B, 4192 MB / 4 / 2 lanes / 750 B).
  assert.equal(big.combinations, 2_000);
  assert.equal(big.candlesPerSetting, Math.floor((4192 * 1024 * 1024) / 4 / 2 / 750));
  assert.equal(big.totalCandles, big.combinations * big.candlesPerSetting);
  assert.ok(big.totalCandles < 9.5e9, "never more than a day of the slowest measured path");
  assert.equal(ceilingsFor({ ...BIG, lanes: 50 }).combinations, 10_000, "at most 10,000 whatever the lanes");
  const small = ceilingsFor(SMALL);
  assert.equal(small.combinations, 1_000);
  assert.equal(small.candlesPerSetting, 300_000, "a small machine's ceiling is never below today's default");
});

test("a device ceiling (CMP-05/06) only ever lowers the account's limits", () => {
  const r = resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "1500" }, BIG);
  const on = limitsFor("admin", { combinations: 300, candlesPerSetting: 1e12, totalBars: Number.NaN }, r);
  assert.equal(on.combinations, 300);
  assert.equal(on.candlesPerSetting, 300_000, "a device never raises a limit");
  assert.equal(on.totalBars, 4_000_000, "an invalid device value is ignored");
});

test("refusals name the limit and who sets it", () => {
  assert.equal(variedProblem([1, 2, 3].map((i) => ({ key: `k${i}`, values: [1] })), { k1: 1, k2: 1, k3: 1 }, "S",
    { variedSettings: 2, valuesPerSetting: 20 }), "Vary at most 2 settings at once.");
  assert.equal(variedProblem([{ key: "k1", values: [1, 2, 3] }], { k1: 1 }, "S", { variedSettings: 4, valuesPerSetting: 2 }),
    "Give at most 2 values for k1.");
  // The defaults are today's.
  assert.equal(variedProblem([1, 2, 3, 4, 5].map((i) => ({ key: `k${i}`, values: [1] })),
    { k1: 1, k2: 1, k3: 1, k4: 1, k5: 1 }, "S"), "Vary at most 4 settings at once.");
  assert.equal(limitSource("admin", "combinations"), "the administrator limit SEARCH_ADMIN_MAX_COMBINATIONS on this server");
  assert.equal(limitSource("user", "combinations"), "the limit the administrator sets for standard accounts");
});

test("the database's budget CHECK is the absolute ceiling (migration 076)", () => {
  const sql = readFileSync(resolve(__dirname, "../src/db/migrations/076_search_budget_ceiling.sql"), "utf8");
  assert.match(sql, new RegExp(`CHECK \\(budget BETWEEN 1 AND ${ABSOLUTE_MAX_COMBINATIONS}\\)`));
  assert.match(sql, new RegExp(`CHECK \\(total BETWEEN 1 AND ${ABSOLUTE_MAX_COMBINATIONS}\\)`));
  assert.ok(ceilingsFor({ ...BIG, lanes: 1_000 }).combinations <= ABSOLUTE_MAX_COMBINATIONS);
});
