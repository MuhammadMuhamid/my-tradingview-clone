/**
 * OWNER17:CMP-04, made ONE limit set by OWNER17:ACCT-A — the one resolver for
 * every account's search/backtest limits. Pure: an injected environment and
 * machine, no database.
 *
 * ACCT-A superseded policy: CMP-04 had an administrator tier and a standard
 * tier (SEARCH_ADMIN_* / SEARCH_USER_*) and an administrator-only queue
 * reserve. Every expectation of those is rewritten below as "one limit set,
 * the same for every account", and the old names as deprecated aliases.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ABSOLUTE_MAX_COMBINATIONS, ENV_SUFFIX, TODAY_ACTIVE_BACKTESTS, ACTIVE_BACKTESTS, forPine, queueRoom, thisMachine, TODAY, TODAY_QUEUED_COMBINATIONS, ceilingsFor, deprecatedEnvNames, envName, limitSource, limitsFor, resolveSearchLimits,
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

test("unset, the one limit set is exactly today's limits (fail closed)", () => {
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
    assert.deepEqual(r.limits, TODAY);
    assert.equal(r.queuedCombinations, TODAY_QUEUED_COMBINATIONS);
    assert.equal(r.queuedCombinations, MAX_QUEUED_SEARCH_COMBINATIONS);
    assert.deepEqual(r.notes, []);
    assert.ok(!("admin" in r) && !("user" in r) && !("adminQueueReserve" in r), "no tier is resolved");
  }
  // The running process (tests set none of these): the same.
  assert.deepEqual(limitsFor(), TODAY);
});

test("ACCT-A: the owner sets one limit for every account (SEARCH_<LIMIT>)", () => {
  const r = resolveSearchLimits({
    SEARCH_MAX_COMBINATIONS: "1500", SEARCH_MAX_CANDLES_PER_SETTING: "600000",
    SEARCH_MAX_VARIED_SETTINGS: "5", SEARCH_MAX_BATCH_MARKETS: "40",
  }, BIG);
  assert.equal(r.limits.combinations, 1500);
  assert.equal(r.limits.candlesPerSetting, 600_000);
  assert.equal(r.limits.variedSettings, 5);
  assert.equal(r.limits.batchMarkets, 40);
  assert.equal(r.limits.totalBars, 4_000_000, "a limit not set keeps today's value");
  assert.equal(r.queuedCombinations, 1500, "the room fits the largest permitted search");
  assert.equal(limitsFor(undefined, r).combinations, 1500);
  // A limit may also be tightened.
  assert.equal(resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "25" }, BIG).limits.combinations, 25);
  // Every name is documented in .env.example.
  assert.equal(envName("totalCandles"), "SEARCH_MAX_TOTAL_CANDLES");
  assert.deepEqual(deprecatedEnvNames("totalCandles"), ["SEARCH_ADMIN_MAX_TOTAL_CANDLES", "SEARCH_USER_MAX_TOTAL_CANDLES"]);
  assert.equal(Object.keys(ENV_SUFFIX).length, Object.keys(TODAY).length);
  const example = readFileSync(resolve(__dirname, "../.env.example"), "utf8");
  for (const k of Object.keys(TODAY) as (keyof SearchLimits)[]) assert.match(example, new RegExp(`# ${envName(k)}=${TODAY[k]}\\b`), k);
  assert.match(example, /# SEARCH_MAX_ACTIVE_BACKTESTS=20\b/);
  assert.doesNotMatch(example, /# SEARCH_(ADMIN|USER)_MAX_[A-Z_]+=/, "the old tier names are documented only as deprecated");
});

test("ACCT-A: the CMP-04 tier names are deprecated aliases — one alone is used, both: the stricter", () => {
  // The owner's CMP-04 option A (raise only "your tier") now raises the one limit set.
  const a = resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "2000" }, BIG);
  assert.equal(a.limits.combinations, 2000);
  assert.ok(a.notes.some((n) => /SEARCH_ADMIN_MAX_COMBINATIONS: deprecated name .*Rename to SEARCH_MAX_COMBINATIONS/.test(n)), a.notes.join(" | "));
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_TOTAL_CANDLES: "40000000" }, BIG).limits.totalCandles, 40_000_000);
  // Both tiers set: the stricter one, for every account.
  const both = resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "2000", SEARCH_USER_MAX_COMBINATIONS: "500" }, BIG);
  assert.equal(both.limits.combinations, 500);
  assert.ok(both.notes.some((n) => /using 500, the stricter/.test(n)), both.notes.join(" | "));
  // An invalid old value is ignored, not "stricter".
  assert.equal(resolveSearchLimits({ SEARCH_ADMIN_MAX_COMBINATIONS: "abc", SEARCH_USER_MAX_COMBINATIONS: "500" }, BIG).limits.combinations, 500);
  // The new name wins; an old one beside it is ignored and said so.
  const mixed = resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "300", SEARCH_ADMIN_MAX_COMBINATIONS: "2000", SEARCH_USER_MAX_COMBINATIONS: "100" }, BIG);
  assert.equal(mixed.limits.combinations, 300);
  assert.ok(mixed.notes.some((n) => /ignored because SEARCH_MAX_COMBINATIONS is set/.test(n)), mixed.notes.join(" | "));
  // The waiting-backtests setting too.
  assert.equal(resolveSearchLimits({ SEARCH_USER_MAX_ACTIVE_BACKTESTS: "35" }, BIG).activeBacktests, 35);
  assert.equal(resolveSearchLimits({ SEARCH_MAX_ACTIVE_BACKTESTS: "30", SEARCH_USER_MAX_ACTIVE_BACKTESTS: "35" }, BIG).activeBacktests, 30);
});

test("NaN, text, zero, negative and empty values fall back to the default and are reported", () => {
  for (const bad of ["abc", "NaN", "0", "-5", "-0.5", "Infinity", "200abc", "  "]) {
    const r = resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: bad, SEARCH_MAX_TOTAL_BARS: bad }, BIG);
    assert.equal(r.limits.combinations, 200, bad);
    assert.equal(r.limits.totalBars, 4_000_000, bad);
    if (bad.trim() !== "") assert.equal(r.notes.length, 2, `${bad}: ${r.notes.join(" | ")}`);
  }
  assert.equal(resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "250.9" }, BIG).limits.combinations, 250, "whole numbers");
  const q = resolveSearchLimits({ SEARCH_MAX_QUEUED_COMBINATIONS: "-1" }, BIG);
  assert.equal(q.queuedCombinations, 400);
});

test("every value is clamped to a ceiling derived from the machine; nothing is unbounded", () => {
  for (const names of [(k: keyof SearchLimits) => [envName(k)], deprecatedEnvNames]) {
    const huge = Object.fromEntries((Object.keys(TODAY) as (keyof SearchLimits)[]).flatMap((k) => names(k).map((n) => [n, "1e15"])));
    for (const machine of [BIG, SMALL]) {
      const c = ceilingsFor(machine);
      const r = resolveSearchLimits({ ...huge, SEARCH_MAX_QUEUED_COMBINATIONS: "1e15" }, machine);
      for (const k of Object.keys(TODAY) as (keyof SearchLimits)[]) {
        assert.equal(r.limits[k], c[k], k);
        assert.ok(Number.isSafeInteger(c[k]) && c[k] >= TODAY[k], `${k} ceiling never below today's`);
      }
      assert.equal(r.queuedCombinations, c.queuedCombinations);
      assert.ok(r.notes.some((n) => /above this machine's ceiling/.test(n)));
      // A grid at the ceilings is still a safe integer.
      assert.ok(Number.isSafeInteger(c.valuesPerSetting ** c.variedSettings));
    }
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
  const r = resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "1500" }, BIG);
  const on = limitsFor({ combinations: 300, candlesPerSetting: 1e12, totalBars: Number.NaN }, r);
  assert.equal(on.combinations, 300);
  assert.equal(on.candlesPerSetting, 300_000, "a device never raises a limit");
  assert.equal(on.totalBars, 4_000_000, "an invalid device value is ignored");
});

test("refusals name the limit, the same words for every account (no administrator/standard wording)", () => {
  assert.equal(variedProblem([1, 2, 3].map((i) => ({ key: `k${i}`, values: [1] })), { k1: 1, k2: 1, k3: 1 }, "S",
    { variedSettings: 2, valuesPerSetting: 20 }), "Vary at most 2 settings at once.");
  assert.equal(variedProblem([{ key: "k1", values: [1, 2, 3] }], { k1: 1 }, "S", { variedSettings: 4, valuesPerSetting: 2 }),
    "Give at most 2 values for k1.");
  // The defaults are today's.
  assert.equal(variedProblem([1, 2, 3, 4, 5].map((i) => ({ key: `k${i}`, values: [1] })),
    { k1: 1, k2: 1, k3: 1, k4: 1, k5: 1 }, "S"), "Vary at most 4 settings at once.");
  assert.equal(limitSource("combinations"), "the limit SEARCH_MAX_COMBINATIONS set on this server");
  assert.doesNotMatch(limitSource("totalCandles"), /administrator|standard/i);
});

test("the database's budget CHECK is the absolute ceiling (migration 076)", () => {
  const sql = readFileSync(resolve(__dirname, "../src/db/migrations/076_search_budget_ceiling.sql"), "utf8");
  assert.match(sql, new RegExp(`CHECK \\(budget BETWEEN 1 AND ${ABSOLUTE_MAX_COMBINATIONS}\\)`));
  assert.match(sql, new RegExp(`CHECK \\(total BETWEEN 1 AND ${ABSOLUTE_MAX_COMBINATIONS}\\)`));
  assert.ok(ceilingsFor({ ...BIG, lanes: 1_000 }).combinations <= ABSOLUTE_MAX_COMBINATIONS);
});

test("ACCT-A (supersedes CMP-04 review MEDIUM-1): every account's search shares the same queue room", () => {
  const r = resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "2000" }, BIG);
  assert.equal(r.queuedCombinations, 2000, "the room fits the largest permitted search");
  assert.equal(queueRoom(0, r), 2000);
  assert.equal(queueRoom(500, r), 1500);
  assert.equal(queueRoom(2000, r), 0);
});

test("review MEDIUM-2: a Pine search's candles per setting have the Pine worker's own measured ceiling", () => {
  const c = ceilingsFor(BIG);
  // Half of 512 MB at 410 B a bar (≈654k) is below half of 45 s at 21.8 µs a bar (≈1.03M) and the native 732k.
  assert.equal(c.pineCandlesPerSetting, Math.floor((512 * 1024 * 1024) / 2 / 410));
  assert.ok(c.pineCandlesPerSetting < c.candlesPerSetting);
  // A short time budget binds instead; never below today's 300,000.
  assert.equal(ceilingsFor({ ...BIG, pineSearchTimeMs: 20_000 }).pineCandlesPerSetting, Math.floor(20 / 2 / 21.8e-6));
  assert.equal(ceilingsFor(SMALL).pineCandlesPerSetting, 300_000);
  const r = resolveSearchLimits({ SEARCH_MAX_CANDLES_PER_SETTING: "1e9", SEARCH_MAX_BARS_PER_SETTING: "1e9" }, BIG);
  assert.equal(r.limits.candlesPerSetting, c.candlesPerSetting, "the native ceiling for a native search");
  const pine = forPine(r.limits, r);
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
      const r = resolveSearchLimits({ SEARCH_MAX_COMBINATIONS: "1e15", SEARCH_USER_MAX_TOTAL_CANDLES: "1e15" }, { ...BIG, [key]: bad });
      assert.equal(r.limits.combinations, c.combinations);
      assert.equal(r.limits.totalCandles, c.totalCandles);
    }
  }
});

test("review H1 / recheck N1: one backtest has its own candle limit, its default the heap-and-lanes ceiling", () => {
  // floor(apiHeap / 2 / lanes / 750 B): BIG (4,192 MB, 2 lanes) ≈ 1.47M, which admits BT-02 (~985k).
  const big = Math.floor((4192 * 1024 * 1024) / 2 / 2 / 750);
  assert.equal(ceilingsFor(BIG).candlesPerBacktest, big);
  assert.equal(resolveSearchLimits({}, BIG).candlesPerBacktest, big, "unset: the measured ceiling");
  assert.ok(big > 985_000 && big < 1_500_000, `${big}`);
  // More lanes or a smaller heap lower it; never below today's 300,000.
  assert.equal(ceilingsFor({ ...BIG, lanes: 4 }).candlesPerBacktest, Math.floor((4192 * 1024 * 1024) / 2 / 4 / 750));
  assert.equal(ceilingsFor(SMALL).candlesPerBacktest, Math.floor((512 * 1024 * 1024) / 2 / 1 / 750));
  assert.equal(ceilingsFor({ ...SMALL, apiHeapBytes: 64 * 1024 * 1024 }).candlesPerBacktest, 300_000);
  // A setting may lower it, and is clamped to the ceiling above it (said in the start-up notes).
  assert.equal(resolveSearchLimits({ SEARCH_MAX_CANDLES_PER_BACKTEST: "500000" }, BIG).candlesPerBacktest, 500_000);
  const over = resolveSearchLimits({ SEARCH_MAX_CANDLES_PER_BACKTEST: "3000000" }, BIG);
  assert.equal(over.candlesPerBacktest, big);
  assert.ok(over.notes.some((n) => /SEARCH_MAX_CANDLES_PER_BACKTEST=3000000 is above this machine's ceiling; using/.test(n)), over.notes.join(" | "));
  assert.equal(resolveSearchLimits({ SEARCH_MAX_CANDLES_PER_BACKTEST: "-1" }, BIG).candlesPerBacktest, big);
  // A search setting's own bound is unchanged by it.
  assert.equal(resolveSearchLimits({ SEARCH_MAX_CANDLES_PER_BACKTEST: "500000" }, BIG).limits.candlesPerSetting, 300_000);
});

test("review LOW-2: an account's waiting backtests are their own setting, not the batch size", () => {
  assert.equal(TODAY_ACTIVE_BACKTESTS, 20);
  assert.equal(ACTIVE_BACKTESTS, 20);
  const r = resolveSearchLimits({ SEARCH_MAX_BATCH_MARKETS: "100" }, BIG);
  assert.equal(r.limits.batchMarkets, 100);
  assert.equal(r.activeBacktests, 20, "raising the batch size does not raise the waiting backtests");
  assert.equal(resolveSearchLimits({ SEARCH_MAX_ACTIVE_BACKTESTS: "35" }, BIG).activeBacktests, 35);
  assert.equal(resolveSearchLimits({ SEARCH_MAX_ACTIVE_BACKTESTS: "1e9" }, BIG).activeBacktests, 100);
  assert.equal(resolveSearchLimits({ SEARCH_MAX_ACTIVE_BACKTESTS: "-3" }, BIG).activeBacktests, 20);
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

test("fail-closed: unconfigured, the search queue admits exactly what 973fd49 did, for every account", () => {
  for (const machine of [BIG, SMALL]) {
    const d = resolveSearchLimits({}, machine);
    // 973fd49: room = MAX_QUEUED_SEARCH_COMBINATIONS (400) − every search setting waiting, for every account.
    assert.equal(d.queuedCombinations, MAX_QUEUED_SEARCH_COMBINATIONS);
    for (const waiting of [0, 1, 199, 200, 399, 400, 450]) {
      assert.equal(queueRoom(waiting, d), MAX_QUEUED_SEARCH_COMBINATIONS - waiting, `${waiting} waiting`);
    }
    assert.equal(d.activeBacktests, 20);
  }
  // Raising only the shared room raises it for everyone.
  assert.equal(resolveSearchLimits({ SEARCH_MAX_QUEUED_COMBINATIONS: "1000" }, BIG).queuedCombinations, 1000);
});
