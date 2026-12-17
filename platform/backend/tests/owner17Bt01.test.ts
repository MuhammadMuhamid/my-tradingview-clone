/*
 * OWNER17:BT-01 / BT-02 — the owner's chart backtests of 2026-12-16.
 *
 * BT-01: Nasdaq AAPL 1d, ma_rr_v9 defaults, 2025-07-01 → 2026-12-17 was refused
 * on an Alpaca IEX hole on 2024-12-23 — six months before the start — because
 * the 400-bar 1h SMA (MA 3) asked for 3× its length of warm-up. An SMA is exact
 * after `len` bars. BT-02: Coinbase SOL-USDT 1d failed with undici's bare
 * "fetch failed" after 140 s of paging 1-minute history, with no retry.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MA_RR_V9_DEFAULTS, maWarmupBars, requiredFeeds, resolveParams } from "../src/engine/strategies/ma_rr_v9/params";
import { maByType } from "../src/ta/core";
import { BacktestMarketError } from "../src/engine/marketSource";
import { feedUsesSentence, withFeedUses } from "../src/engine/backtester";
import { ProviderHttpError, isTransientNetworkError, withProviderRetry } from "../src/market/retry";

test("finite-window MAs warm up for their length; recursive ones keep 3×", () => {
  assert.equal(maWarmupBars("SMA", 400), 400);
  assert.equal(maWarmupBars("WMA", 50), 50);
  assert.equal(maWarmupBars("VWMA", 20), 20);
  assert.equal(maWarmupBars("HMA", 100), 110);
  assert.equal(maWarmupBars("EMA", 400), 1200);
  assert.equal(maWarmupBars("RMA", 14), 42);
});

/** The owner's chart-tester settings of runs 62a00ffa (AAPL) and c92a7e64 (SOL-USDT) — identical. */
const OWNER_PARAMS = {"stTf":"5","useRR":true,"ma1_en":true,"ma1_tf":"1","ma3_en":true,"ma3_tf":"60","stMult":2.5,"long_en":true,"ma1_len":200,"ma3_len":400,"rrRatio":2,"exitMaTf":"240","ma1_type":"SMA","ma3_type":"SMA","qty_cash":930,"rrBufAtr":0.1,"rrTp1Pct":2,"rrTp2Pct":4,"stAtrLen":15,"useBtcMa":true,"btcEnable":false,"btcMa1_tf":"60","exitMaLen":100,"hlBreakTf":"15","maPrimary":true,"rrSwingLb":10,"rrTp1Size":40,"rrTp2Size":30,"atrLenExit":7,"btcMa1_len":200,"rrTrailPct":3,"rsiLongMax":70,"rsiLongMin":45,"useMaTrend":true,"minSlDistAtr":0.25,"rrUseTrailSl":false,"useRsiFilter":false,"hlBreakPivLen":9,"maxConsecLoss":2,"rrTrailActPct":0,"useExitLongMa":true,"useSuperTrend":false,"qty_pct_equity":100,"requireMaSlope":false,"rrUsePartialTp":false,"useExitBelowSt":true,"useHlBreakExit":true,"choppyPauseBars":20,"useChoppyFilter":true,"useExitBelowMa1":true,"cooldownBarsAfterExit":0};

test("the owner's settings on a 1d chart: the 1h SMA asks for 530 bars (was 1,215), named MA 3; an EMA keeps 3×", () => {
  const needs = requiredFeeds(resolveParams(OWNER_PARAMS), "1d");
  const h1 = needs.find((n) => n.symbol === null && n.interval === "1h")!;
  // 400 for the SMA + its slope look-back of 5 daily chart bars = 120 hourly bars + 10.
  assert.equal(h1.warmupBars, 400 + 5 * 24 + 10);
  assert.deepEqual(h1.uses, ["MA 3"]);
  const exit = needs.find((n) => n.interval === "4h")!;
  assert.equal(exit.warmupBars, 100 + 10);
  assert.deepEqual(exit.uses, ["exit MA"]);
  assert.deepEqual(needs.find((n) => n.interval === "1m")!.uses, ["MA 1"]);
  const ema = requiredFeeds(resolveParams({ ...OWNER_PARAMS, ma3_type: "EMA" }), "1d")
    .find((n) => n.interval === "1h")!;
  assert.equal(ema.warmupBars, 400 * 3 + 5 * 24 + 10);
  void MA_RR_V9_DEFAULTS;
});

test("REVIEW H1: an MA finer than the chart warms up for its slope look-back in CHART bars", () => {
  // MA 1 on 1m, slope look-back 5 chart bars. On a 5m chart that is 25 one-minute bars.
  const on5m = requiredFeeds(resolveParams({ ...OWNER_PARAMS, requireMaSlope: true }), "5m").find((n) => n.interval === "1m")!;
  assert.equal(on5m.warmupBars, 200 + 5 * 5 + 10);
  // The 1h SMA (MA 3) on a 15m chart is coarser than the chart: lb of its own bars.
  const h1 = requiredFeeds(resolveParams({ ...OWNER_PARAMS, requireMaSlope: true }), "15m").find((n) => n.interval === "1h")!;
  assert.equal(h1.warmupBars, 400 + 5 + 10);
  // On the 1d chart the exact need (200 + 5·1440 + 10) exceeds the per-feed cap of 5,000 bars that
  // applied before this change too (it then asked 615): the cap is kept and now binds.
  const on1d = requiredFeeds(resolveParams(OWNER_PARAMS), "1d").find((n) => n.interval === "1m")!;
  assert.equal(on1d.warmupBars, 5000);
});

test("each finite-window MA is the same value with exactly its warm-up as with all history", () => {
  // A deterministic walk; no market data involved.
  const n = 3000;
  const src: number[] = []; const vol: number[] = [];
  let x = 100;
  for (let i = 0; i < n; i++) { x += Math.sin(i * 0.37) * 1.3 + Math.cos(i * 0.11) * 0.7; src.push(x); vol.push(1000 + (i * 7919) % 500); }
  for (const type of ["SMA", "WMA", "VWMA", "HMA"] as const) {
    for (const len of [5, 50, 400]) {
      const slope = 5;
      const keep = maWarmupBars(type, len) + slope + 10;
      const full = maByType(type, src, len, vol);
      const tail = maByType(type, src.slice(n - keep - 300), len, vol.slice(n - keep - 300));
      // The first simulated bar and its slope look-back, and every bar after, agree.
      for (let k = 0; k < 300; k++) {
        const a = full[n - 300 + k]!; const b = tail[keep + k]!;
        assert.ok(Number.isFinite(b), `${type}(${len}) undefined at simulated bar ${k}`);
        assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)), `${type}(${len}) bar ${k}: ${a} vs ${b}`);
      }
      // …including the slope look-back before the first simulated bar.
      const back = tail[keep - slope]!;
      assert.ok(Number.isFinite(back), `${type}(${len}) slope look-back undefined`);
    }
  }
});

test("a feed refusal names the settings that read it and how far back; other errors pass through", () => {
  const need = { interval: "1h" as const, warmupBars: 415, uses: ["MA 3"] };
  const out = withFeedUses(new BacktestMarketError("Nasdaq AAPL 15m: there is no bar …", 422), need, "1d") as BacktestMarketError;
  assert.ok(out instanceof BacktestMarketError);
  assert.equal(out.statusCode, 422);
  assert.match(out.message, /there is no bar … These 1h bars are read for MA 3, with 415 bars of warm-up before the start\. Changing the timeframe of that setting, or turning it off, avoids this read\.$/);
  const plain = new Error("boom");
  assert.equal(withFeedUses(plain, need, "1d"), plain);
  assert.equal(feedUsesSentence({ interval: "1d", warmupBars: 120, uses: ["the chart"] }, "1d"),
    " These 1d bars are read for the chart itself, with 120 bars of warm-up before the start.");
  // The chart's own feed cannot be avoided by changing a setting that also reads it.
  assert.equal(feedUsesSentence({ interval: "1h", warmupBars: 415, uses: ["the chart", "MA 3"] }, "1h"),
    " These 1h bars are read for the chart itself and MA 3, with 415 bars of warm-up before the start.");
});

const policy = { maxAttempts: 4, baseDelayMs: 1, maximumDelayMs: 1, retryableStatuses: [503] };
const noSleep = async () => {};

test("a dropped connection or a request timeout is retried; the next attempt's answer is used", async () => {
  for (const make of [() => new TypeError("fetch failed"), () => new DOMException("timed out", "TimeoutError")]) {
    let calls = 0;
    const got = await withProviderRetry(async () => { calls += 1; if (calls < 3) throw make(); return "page"; }, policy, noSleep);
    assert.equal(got, "page");
    assert.equal(calls, 3);
  }
});

test("a cancel (AbortError) and a non-retryable HTTP status stop at once; attempts stay bounded", async () => {
  let calls = 0;
  await assert.rejects(withProviderRetry(async () => { calls += 1; throw new DOMException("aborted", "AbortError"); }, policy, noSleep),
    (e: Error) => e.name === "AbortError");
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withProviderRetry(async () => { calls += 1; throw new ProviderHttpError("x", 400); }, policy, noSleep));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withProviderRetry(async () => { calls += 1; throw new TypeError("fetch failed"); }, policy, noSleep));
  assert.equal(calls, 4);
  assert.equal(isTransientNetworkError(new TypeError("Cannot read properties of undefined")), false);
});
