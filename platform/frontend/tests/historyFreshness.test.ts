/**
 * A window that is long enough can still be hours behind the market.
 *
 * These are the eight cases Wave A names, driven against the pure freshness
 * rules and against `repairStaleTail` with a stubbed API — no chart, no cache
 * and no network. Every assertion is about TIME, because the defect was that
 * the old acceptance rule only knew about COUNT.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  barsBehind, claimTailRepair, formingOpenTime, inspectTail, isTailStale,
  lastClosedOpenTime, releaseTailRepair, resetTailRepairs, spliceTail,
  TAIL_TOLERANCE_BARS, tailGapBars, tailRepairRange,
} from "../lib/historyFreshness";
import {
  heldWindow, loadCandleWindow, mergeLiveBarsInto, repairStaleTail,
} from "../lib/useCandleHistory";
import { INTERVAL_MS, type Candle, type Interval } from "../lib/types";

const MIN = 60_000;
const DAY = 86_400_000;

function candle(openTime: number, interval: Interval = "1m", close = 100): Candle {
  return {
    symbol: "BTCUSDT", interval, openTime, open: close, high: close, low: close, close,
    volume: 1, closeTime: openTime + INTERVAL_MS[interval] - 1,
  };
}

/** `count` contiguous bars ending on the slot that opens at `lastOpen`. */
function series(lastOpen: number, count: number, interval: Interval = "1m"): Candle[] {
  const step = INTERVAL_MS[interval];
  return Array.from({ length: count }, (_, i) => candle(lastOpen - (count - 1 - i) * step, interval));
}

// ── grid arithmetic ─────────────────────────────────────────────────────────

test("the forming slot and the newest closed slot are one interval apart", () => {
  const now = 1_700_000_123_456;
  for (const interval of ["1m", "5m", "1h", "1d"] as Interval[]) {
    const forming = formingOpenTime(now, interval);
    assert.equal(forming % INTERVAL_MS[interval], 0, `${interval} forming slot is on the grid`);
    assert.ok(forming <= now && now < forming + INTERVAL_MS[interval]);
    assert.equal(lastClosedOpenTime(now, interval), forming - INTERVAL_MS[interval]);
  }
});

test("a window ending on the forming bar OR the newest closed bar is zero behind", () => {
  const now = 10 * MIN + 12_345;
  assert.equal(barsBehind(formingOpenTime(now, "1m"), "1m", now), 0, "forming bar held");
  assert.equal(barsBehind(lastClosedOpenTime(now, "1m"), "1m", now), 0, "newest closed bar held");
  // A bar stamped in the future is a clock disagreement, never "ahead".
  assert.equal(barsBehind(formingOpenTime(now, "1m") + 5 * MIN, "1m", now), 0);
  assert.equal(barsBehind(null, "1m", now), Number.POSITIVE_INFINITY);
});

// ── case 1: enough bars, fresh tail → no refresh ────────────────────────────

test("case 1 — a long window ending at the current slot is not stale", () => {
  const now = 5_000 * MIN + 30_000;
  const fresh = series(formingOpenTime(now, "1m"), 10_000);
  assert.equal(fresh.length, 10_000);
  assert.equal(isTailStale(fresh, "1m", now), false);
});

// ── case 2: enough bars, stale tail → refresh ───────────────────────────────

test("case 2 — ten thousand bars that end three hours ago ARE stale", () => {
  const now = 100_000 * MIN;
  const stale = series(formingOpenTime(now, "1m") - 180 * MIN, 10_000);
  assert.equal(stale.length, 10_000, "the count-based rule would have accepted this");
  const tail = inspectTail(stale, "1m", now);
  assert.equal(tail.behind, 179);
  assert.equal(tail.stale, true);
});

// ── case 4: the exact interval boundary must be quiet ───────────────────────

test("case 4 — at an exact boundary, the bar that just closed is tolerated", () => {
  const now = 1_000 * MIN; // exactly on the grid
  assert.equal(formingOpenTime(now, "1m"), now);
  // Store ends on the bar that closed one slot ago: nobody has fetched the
  // newly closed one yet. Refreshing here would fire at every boundary.
  const atBoundary = series(now - 2 * MIN, 600);
  assert.equal(barsBehind(now - 2 * MIN, "1m", now), TAIL_TOLERANCE_BARS);
  assert.equal(isTailStale(atBoundary, "1m", now), false);
  // One more slot back is a gap no boundary explains.
  assert.equal(isTailStale(series(now - 3 * MIN, 600), "1m", now), true);
});

// ── case 5: daily and other large intervals scale by construction ───────────

test("case 5 — the same rule on 1d means days, not minutes", () => {
  const now = 20_000 * DAY + 3 * 3_600_000;
  const yesterday = series(formingOpenTime(now, "1d") - DAY, 400, "1d");
  assert.equal(isTailStale(yesterday, "1d", now), false, "yesterday's close is current");
  const threeDaysBack = series(formingOpenTime(now, "1d") - 3 * DAY, 400, "1d");
  assert.equal(isTailStale(threeDaysBack, "1d", now), true);
  // The same series read on a 1m grid would be millions of bars behind: the
  // threshold is a count of SLOTS, so it scales with the timeframe by itself.
  assert.equal(barsBehind(formingOpenTime(now, "1d") - 3 * DAY, "1d", now), 2);
});

// ── the repair is bounded ───────────────────────────────────────────────────

test("the repair asks for the tail, never the whole window", () => {
  const now = 100_000 * MIN;
  const last = formingOpenTime(now, "1m") - 180 * MIN;
  const range = tailRepairRange(last, "1m", now, 10_000);
  assert.equal(range.from, last, "overlaps the newest stored bar so a bad boundary is overwritten");
  assert.equal(range.to, now);
  assert.ok((range.to - range.from) / MIN < 200, "a three-hour gap costs ~180 bars, not 10,000");

  // An empty or ancient window is floored at the window's own depth.
  const floored = tailRepairRange(null, "1m", now, 500);
  assert.equal(floored.from, formingOpenTime(now, "1m") - 500 * MIN);
});

test("splicing a tail overwrites the slots it covers and respects the window depth", () => {
  const held = series(10 * MIN, 6);
  const tail = [candle(9 * MIN, "1m", 999), candle(10 * MIN, "1m", 1000), candle(11 * MIN, "1m", 1001)];
  const merged = spliceTail(held, tail, 6);
  assert.deepEqual(merged.map((c) => c.openTime / MIN), [6, 7, 8, 9, 10, 11]);
  assert.deepEqual(merged.slice(-3).map((c) => c.close), [999, 1000, 1001], "tail is the authority");

  assert.equal(spliceTail(held, [], 6), held, "an empty answer changes nothing");
  const older = spliceTail(held, [candle(3 * MIN, "1m", 5)], 6);
  assert.equal(older, held, "an older-only answer must not truncate a good window");
});

// ── cases 3, 6, 7, 8: the loader's repair behaviour ─────────────────────────

interface Stub {
  backfills: { from: string; to: string }[];
  ranges: { from: number; to: number }[];
  answer: Candle[] | Error;
}

/**
 * `repairStaleTail` reaches the network through the `api` module singleton, so
 * the stub is installed on it. Restored by every test that installs one.
 */
async function withStubbedApi<T>(
  stub: Stub, run: () => Promise<T>
): Promise<T> {
  const mod = await import("../lib/api");
  const api = mod.api as unknown as Record<string, unknown>;
  const realBackfill = api.backfill;
  const realRange = api.candlesRange;
  api.backfill = async (_s: string, _i: string, from: string, to: string) => {
    stub.backfills.push({ from, to });
    if (stub.answer instanceof Error) throw stub.answer;
    return { fetched: 0 };
  };
  api.candlesRange = async (_s: string, _i: string, from: number, to: number) => {
    stub.ranges.push({ from, to });
    if (stub.answer instanceof Error) throw stub.answer;
    return stub.answer;
  };
  try { return await run(); }
  finally { api.backfill = realBackfill; api.candlesRange = realRange; }
}

const REQUEST = { symbol: "BTCUSDT", interval: "1m" as Interval, bars: 500 };

test("case 3/2 — a stale window is repaired from the tail and becomes current", async () => {
  resetTailRepairs();
  const now = Date.now();
  const forming = formingOpenTime(now, "1m");
  const stale = series(forming - 20 * MIN, 500);
  const tail = series(forming, 21);
  const stub: Stub = { backfills: [], ranges: [], answer: tail };

  const out = await withStubbedApi(stub, () =>
    repairStaleTail(REQUEST, stale, new AbortController().signal));

  assert.equal(stub.backfills.length, 1, "exactly one bounded backfill");
  assert.equal(stub.ranges.length, 1, "exactly one bounded range read");
  assert.equal(isTailStale(out, "1m", Date.now()), false, "the window is current afterwards");
  assert.equal(out.length, 500, "the window depth is preserved");
});

test("case 6 — a failed refresh keeps the real window and stays honestly stale", async () => {
  resetTailRepairs();
  const now = Date.now();
  const stale = series(formingOpenTime(now, "1m") - 20 * MIN, 500);
  const stub: Stub = { backfills: [], ranges: [], answer: new Error("market data host refused") };

  const out = await withStubbedApi(stub, () =>
    repairStaleTail(REQUEST, stale, new AbortController().signal));

  assert.equal(out, stale, "a failed repair does not discard a real window");
  assert.equal(isTailStale(out, "1m", Date.now()), true, "and it still reads as stale");
});

test("a repair cannot loop: the second attempt inside the cooldown is not made", async () => {
  resetTailRepairs();
  const now = Date.now();
  const stale = series(formingOpenTime(now, "1m") - 20 * MIN, 500);
  const stub: Stub = { backfills: [], ranges: [], answer: [] };

  await withStubbedApi(stub, async () => {
    await repairStaleTail(REQUEST, stale, new AbortController().signal);
    await repairStaleTail(REQUEST, stale, new AbortController().signal);
    await repairStaleTail(REQUEST, stale, new AbortController().signal);
  });
  assert.equal(stub.backfills.length, 1, "a pair with no newer bars is asked once, not once per load");
});

test("case 7 — the cooldown is per window, so a symbol switch is not suppressed", () => {
  resetTailRepairs();
  const now = 1_000_000;
  assert.equal(claimTailRepair("BTCUSDT|1m|500", now), true);
  assert.equal(claimTailRepair("BTCUSDT|1m|500", now + 1_000), false, "same window, inside cooldown");
  assert.equal(claimTailRepair("SOLUSDT|1m|500", now + 1_000), true, "another symbol is its own claim");
  assert.equal(claimTailRepair("BTCUSDT|1h|500", now + 1_000), true, "another interval too");
  assert.equal(claimTailRepair("BTCUSDT|1m|500", now + 61_000), true, "after the cooldown");
});

test("an abort during a repair propagates rather than being swallowed as a failure", async () => {
  resetTailRepairs();
  const now = Date.now();
  const stale = series(formingOpenTime(now, "1m") - 20 * MIN, 500);
  const abort = new Error("aborted");
  abort.name = "AbortError";
  const stub: Stub = { backfills: [], ranges: [], answer: abort };

  await assert.rejects(
    () => withStubbedApi(stub, () => repairStaleTail(REQUEST, stale, new AbortController().signal)),
    (err: Error) => err.name === "AbortError");
});

test("case 8 — a live tick during a repair advances a current window, and cannot hide a hole", () => {
  const now = Date.now();
  const forming = formingOpenTime(now, "1m");

  // A window that is current: the next bar simply extends it and it stays current.
  const current = series(forming - MIN, 500);
  assert.equal(isTailStale([...current, candle(forming)], "1m", now), false);

  // A window that is twenty minutes behind: appending the current bar would
  // leave a nineteen-bar hole immediately behind the newest bar. Measuring
  // only the distance to the grid would call that fresh, which is how a chart
  // comes to be visibly wrong AND affirmatively claiming to be right.
  const stale = series(forming - 20 * MIN, 500);
  assert.equal(isTailStale(stale, "1m", now), true);
  assert.equal(isTailStale([...stale, candle(forming)], "1m", now), true,
    "a tick reveals a hole; it does not repair one");
});

// ── a live bar must not stitch across a hole, and must not hide one ─────────

test("a hole at the tail is staleness, even when the newest bar is current", () => {
  const now = 100_000 * MIN;
  const forming = formingOpenTime(now, "1m");
  // What a reconnect after a three-hour outage produces if the tick is simply
  // appended: a window whose NEWEST bar is the current slot, with a hole
  // immediately behind it. Measuring only distance-to-grid calls this fresh.
  const stitched = [...series(forming - 180 * MIN, 500), candle(forming)];
  assert.equal(barsBehind(forming, "1m", now), 0, "its newest bar IS current");
  assert.equal(tailGapBars(stitched, "1m"), 179);
  assert.equal(isTailStale(stitched, "1m", now), true,
    "and the window is still behind the market, which it must say");

  // A contiguous window is unaffected, and so is a single-slot hole, which is
  // the ordinary boundary case rather than an outage.
  assert.equal(tailGapBars(series(forming, 500), "1m"), 0);
  const oneSlot = [...series(forming - 2 * MIN, 500), candle(forming)];
  assert.equal(tailGapBars(oneSlot, "1m"), 1);
  assert.equal(isTailStale(oneSlot, "1m", now), false);
  assert.equal(tailGapBars([], "1m"), 0);
  assert.equal(tailGapBars([candle(forming)], "1m"), 0);
});

test("merging refuses to stitch a live bar across a gap and reports the window behind", () => {
  const now = Date.now();
  const forming = formingOpenTime(now, "1m");
  const held = heldWindow(series(forming - 180 * MIN, 500),
    { symbol: "BTCUSDT", interval: "1m", bars: 500 });
  assert.equal(held.stale, true, "the window was already behind");

  const after = mergeLiveBarsInto(held, null, candle(forming));
  assert.equal(after.candles.length, 500, "the far-future bar is not appended");
  assert.equal(after.candles[after.candles.length - 1]!.openTime, forming - 180 * MIN);
  assert.equal(after.stale, true);
  // Repeated ticks must not churn a new object each time, or every frame of a
  // disconnected feed would re-render every pane.
  assert.equal(mergeLiveBarsInto(after, null, candle(forming + MIN)), after);
});

test("an ordinary next bar still merges, and clears staleness", () => {
  const now = Date.now();
  const forming = formingOpenTime(now, "1m");
  const held = heldWindow(series(forming - MIN, 500),
    { symbol: "BTCUSDT", interval: "1m", bars: 500 });
  const after = mergeLiveBarsInto(held, null, candle(forming));
  assert.equal(after.candles[after.candles.length - 1]!.openTime, forming);
  assert.equal(after.stale, false);
});

test("an explicit reload may repair inside the cooldown; an automatic one may not", () => {
  resetTailRepairs();
  const now = 2_000_000;
  assert.equal(claimTailRepair("K", now), true);
  assert.equal(claimTailRepair("K", now + 1_000), false, "the automatic path is held off");
  // What `reload()` does: a deliberate refresh is the user saying try again now.
  releaseTailRepair("K");
  assert.equal(claimTailRepair("K", now + 1_000), true);
});

test("the cooldown map evicts the least recently claimed window, not the hottest", () => {
  resetTailRepairs();
  let t = 0;
  for (let i = 0; i < 64; i++) claimTailRepair(`k${i}`, (t += 1));
  // Re-claim the oldest so it becomes the most recent, then overflow by one.
  releaseTailRepair("k0");
  claimTailRepair("k0", (t += 1));
  claimTailRepair("k64", (t += 1));
  // k1 was evicted (least recent), so it may claim again immediately; k0 was
  // refreshed, so it is still held off.
  assert.equal(claimTailRepair("k1", t + 1), true);
  assert.equal(claimTailRepair("k0", t + 1), false);
});

test("a symbol with nothing stored is backfilled once, not twice", async () => {
  resetTailRepairs();
  const calls: string[] = [];
  const mod = await import("../lib/api");
  const api = mod.api as unknown as Record<string, unknown>;
  const real = { c: api.candles, r: api.candlesRange, b: api.backfill };
  api.candles = async () => { calls.push("candles"); return [] as Candle[]; };
  api.candlesRange = async () => { calls.push("range"); return [] as Candle[]; };
  api.backfill = async () => { calls.push("backfill"); return { fetched: 0 }; };
  try {
    await loadCandleWindow(REQUEST, new AbortController().signal);
  } finally {
    api.candles = real.c; api.candlesRange = real.r; api.backfill = real.b;
  }
  assert.equal(calls.filter((c) => c === "backfill").length, 1,
    "the depth path already fetched the whole window; the tail repair must not repeat it");
});

test("DATA-06: an FX/metal window that ends at Friday's close is a closed market, not a stale feed (the relay says which)", async () => {
  const now = Date.now();
  const forming = formingOpenTime(now, "15m");
  // Two days behind the grid: a weekend.
  const bars = series(forming - 2 * DAY, 300, "15m");
  for (const symbol of ["instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", "instrument:v1:OANDA:commodity:XAU:USD:USD:cash"]) {
    assert.equal(heldWindow(bars, { symbol, interval: "15m", bars: 300 }).stale, false, symbol);
    const signal = new AbortController().signal;
    assert.equal(await repairStaleTail({ symbol, interval: "15m", bars: 300 }, bars, signal), bars,
      `${symbol}: no tail repair is fired at a closed market`);
  }
  // A 24x7 market two days behind IS stale.
  assert.equal(heldWindow(bars, { symbol: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot", interval: "15m", bars: 300 }).stale, true);
});

test("R22-01: missingSlots counts slots with no bar, and never a zero-volume flat bar", async () => {
  const { missingSlots } = await import("../lib/historyFreshness");
  const step = 5 * 60_000;
  const bar = (i: number, volume = 1): Candle => ({
    symbol: "SOLUSDT", interval: "5m", openTime: i * step, closeTime: (i + 1) * step - 1,
    open: 60, high: 60, low: 60, close: 60, volume,
  } as Candle);
  assert.equal(missingSlots([bar(0), bar(1, 0), bar(2, 0), bar(3)], "5m"), 0,
    "zero-volume flats are bars the venue sent, not holes");
  assert.equal(missingSlots([bar(0), bar(1), bar(5), bar(6), bar(8)], "5m"), 4);
  assert.equal(missingSlots([], "5m"), 0);
  assert.equal(missingSlots([bar(0)], "5m"), 0);
});

test("R25 empty-intervals-2: no-trade intervals the server named are not missing slots; a real hole still is", async () => {
  const { missingSlots } = await import("../lib/historyFreshness");
  const { expandCompact } = await import("../lib/api");
  const step = 5 * 60_000;
  const t = 1_797_000_000_000 - (1_797_000_000_000 % step);
  // Bars at 0, 1, 4, 7: slots 2,3 had no trades (named); 5,6 are a hole.
  const payload = {
    format: "compact-v1" as const, symbol: "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot", interval: "5m" as never,
    stepMs: step, count: 4, noTradeOpens: [t + 2 * step, t + 3 * step],
    bars: [0, 1, 4, 7].map((i) => [t + i * step, 1, 1, 1, 1, 1] as [number, number, number, number, number, number]),
  };
  const candles = expandCompact(payload as never);
  assert.equal(candles[2]!.noTradeBefore, 2, "the bar after the quiet stretch names it");
  assert.equal(candles[3]!.noTradeBefore, undefined);
  assert.equal(missingSlots(candles, "5m" as never), 2, "only the real hole (slots 5–6) is missing");
});
