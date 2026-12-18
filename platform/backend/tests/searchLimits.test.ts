/**
 * OWNER17:CMP-04 — the one resolver for each account tier's search/backtest
 * limits. Pure: an injected environment and machine, no database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ABSOLUTE_MAX_COMBINATIONS, ENV_SUFFIX, TODAY_USER_ACTIVE_BACKTESTS, USER_ACTIVE_BACKTESTS, forPine, queueRoom, thisMachine, TODAY, TODAY_QUEUED_COMBINATIONS, ceilingsFor, envName, limitSource, limitsFor, resolveSearchLimits,
  type Machine, type SearchLimits,
} from "../src/optimizer/searchLimits";
import {
  MAX_BARS_PER_RUN, MAX_BUDGET, MAX_FEED_BARS_PER_RUN, MAX_QUEUED_SEARCH_COMBINATIONS, MAX_TOTAL_BARS,
  MAX_TOTAL_FEED_BARS, MAX_VALUES_PER_PARAM, MAX_VARIED, variedProblem,
} from "../src/optimizer/gridSearch";

/** This machine as measured when written: 2 lanes, 2048 MB native heap, ~4 GB API heap. */
const BIG: Machine = { lanes: 2, nativeHeapMb: 2048, apiHeapBytes: 4192 * 1024 * 1024, pineHeapMb: 512, pineSearchTimeMs: 45_000 };
/** A small one: 1 lane, 256 MB heap, a 512 MB API heap. */
const SMALL: Machine = { lanes: 1, nativeHeapMb: 256, apiHeapBytes: 512 * 1024 * 1024, pineHeapMb: 64, pineSearchTimeMs: 1_000 };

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
  assert.equal(r.queuedCombinations, 500, "standard accounts' room fits their largest permitted search");
  assert.equal(queueRoom("admin", 0, r), 2000, "the administrator gets its own tier's room on top");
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

test("review MEDIUM-1: standard accounts' queued searches never keep the owner's largest search out", () => {
  const r = resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "2000", SEARCH_USER_MAX_COMBINATIONS: "500" }, BIG);
  assert.equal(r.queuedCombinations, 500);
  // Standard accounts are admitted only while every waiting setting fits 500, so at most 500 are theirs...
  assert.equal(queueRoom("user", 0, r), 500);
  assert.equal(queueRoom("user", 500, r), 0);
  // ...and the owner's 2,000-setting search still fits on top of them.
  assert.ok(queueRoom("admin", 500, r) >= 2000);
  assert.equal(r.adminQueueReserve, 2000);
});

test("review MEDIUM-2: a Pine search's candles per setting have the Pine worker's own measured ceiling", () => {
  const c = ceilingsFor(BIG);
  // Half of 512 MB at 410 B a bar (≈654k) is below half of 45 s at 21.8 µs a bar (≈1.03M) and the native 732k.
  assert.equal(c.pineCandlesPerSetting, Math.floor((512 * 1024 * 1024) / 2 / 410));
  assert.ok(c.pineCandlesPerSetting < c.candlesPerSetting);
  // A short time budget binds instead; never below today's 300,000.
  assert.equal(ceilingsFor({ ...BIG, pineSearchTimeMs: 20_000 }).pineCandlesPerSetting, Math.floor(20 / 2 / 21.8e-6));
  assert.equal(ceilingsFor(SMALL).pineCandlesPerSetting, 300_000);
  const r = resolveSearchLimits({ SEARCH_ADMIN_MAX_CANDLES_PER_SETTING: "1e9", SEARCH_ADMIN_MAX_BARS_PER_SETTING: "1e9" }, BIG);
  assert.equal(r.admin.candlesPerSetting, c.candlesPerSetting, "the native ceiling for a native search");
  const pine = forPine(r.admin, r);
  assert.equal(pine.limits.candlesPerSetting, c.pineCandlesPerSetting);
  assert.equal(pine.limits.barsPerSetting, c.pineCandlesPerSetting);
  assert.deepEqual(pine.capped, ["barsPerSetting", "candlesPerSetting"]);
  // Today's defaults are untouched for Pine too.
  assert.deepEqual(forPine(TODAY as SearchLimits, resolveSearchLimits({}, BIG)), { limits: TODAY, capped: [] });
});

test("review LOW-1: a machine input that is not a positive finite number never disables clamping", () => {
  for (const bad of [Number.NaN, Infinity, -1, 0]) {
    for (const key of ["lanes", "nativeHeapMb", "apiHeapBytes", "pineHeapMb", "pineSearchTimeMs"] as const) {
      const c = ceilingsFor({ ...BIG, [key]: bad });
      for (const [k, v] of Object.entries(c)) assert.ok(Number.isSafeInteger(v), `${key}=${bad}: ${k}=${v}`);
      const r = resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "1e15", SEARCH_USER_MAX_TOTAL_CANDLES: "1e15" }, { ...BIG, [key]: bad });
      assert.equal(r.admin.combinations, c.combinations);
      assert.equal(r.user.totalCandles, c.totalCandles);
    }
  }
});

test("review LOW-2: a standard account's waiting backtests are their own setting, not the batch size", () => {
  assert.equal(TODAY_USER_ACTIVE_BACKTESTS, 20);
  assert.equal(USER_ACTIVE_BACKTESTS, 20);
  const r = resolveSearchLimits({ SEARCH_USER_MAX_BATCH_MARKETS: "100" }, BIG);
  assert.equal(r.user.batchMarkets, 100);
  assert.equal(r.userActiveBacktests, 20, "raising the batch size does not raise the waiting backtests");
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_ACTIVE_BACKTESTS: "35" }, BIG).userActiveBacktests, 35);
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_ACTIVE_BACKTESTS: "1e9" }, BIG).userActiveBacktests, 100);
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_ACTIVE_BACKTESTS: "-3" }, BIG).userActiveBacktests, 20);
});

test("the resolver reads the Pine search time budget exactly as the Pine search does", async () => {
  const { PINE_SEARCH_TIME_BUDGET_MS } = await import("../src/pine/searchCombination");
  assert.equal(thisMachine().pineSearchTimeMs, PINE_SEARCH_TIME_BUDGET_MS);
});

test("review LOW-3: a 2,000-setting search ranks on the in-sample window only; later windows never move a row", async () => {
  const { planCombinations, rankResults } = await import("../src/optimizer/gridSearch");
  const varied = [
    { key: "a", values: Array.from({ length: 100 }, (_, i) => i) },
    { key: "b", values: Array.from({ length: 100 }, (_, i) => i) },
  ];
  const plan = planCombinations(varied, 2_000);
  assert.equal(plan.total, 2_000);
  const m = (net: number) => ({ netProfitPct: net, maxDrawdownPct: 1, totalTrades: 40, entries: 40, profitFactor: 1.2 }) as never;
  const children = (later: (i: number) => number) => plan.combinations.map((params, i) => ({
    backtestId: `id-${i}`, params, status: "done" as const, endReason: null, metrics: m(0),
    segments: { available: true, inSample: m(((Number(params.a) * 37 + Number(params.b) * 11) % 997) / 10),
      outOfSample: m(later(i)), holdout: m(-later(i)) },
  }));
  const objective = { metric: "netPct" as const, minTrades: 0, ddWeight: 1, maxDrawdownPct: null };
  const order = (later: (i: number) => number) => rankResults(children(later), varied, objective).map((r) => r.backtestId);
  const base = order(() => 0);
  assert.deepEqual(order((i) => i * 1000), base, "out-of-sample / holdout rising with plan order change nothing");
  assert.deepEqual(order((i) => -i * 1000), base);
  assert.deepEqual(order((i) => ((i * 7919) % 2000) - 1000), base);
});

test("fail-closed: unconfigured, the search queue admits exactly what 973fd49 did, for both tiers", () => {
  for (const machine of [BIG, SMALL]) {
    const d = resolveSearchLimits({}, machine);
    // 973fd49: room = MAX_QUEUED_SEARCH_COMBINATIONS (400) − every search setting waiting, for every account.
    assert.equal(d.queuedCombinations, MAX_QUEUED_SEARCH_COMBINATIONS);
    assert.equal(d.adminQueueReserve, 0);
    for (const waiting of [0, 1, 199, 200, 399, 400, 450]) {
      assert.equal(queueRoom("user", waiting, d), MAX_QUEUED_SEARCH_COMBINATIONS - waiting, `user, ${waiting} waiting`);
      assert.equal(queueRoom("admin", waiting, d), MAX_QUEUED_SEARCH_COMBINATIONS - waiting, `admin, ${waiting} waiting`);
    }
    assert.equal(d.userActiveBacktests, 20);
  }
  // Tightening a tier, or raising only the shared room, adds no administrator reserve.
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_COMBINATIONS: "50" }, BIG).adminQueueReserve, 0);
  assert.equal(resolveSearchLimits({ SEARCH_MAX_QUEUED_COMBINATIONS: "1000" }, BIG).adminQueueReserve, 0);
  // Raising either tier reserves the administrator's whole search.
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_COMBINATIONS: "300" }, BIG).adminQueueReserve, 200);
  assert.equal(resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "800" }, BIG).adminQueueReserve, 800);
});
