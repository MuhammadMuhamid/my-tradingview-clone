/**
 * OWNER17 AL-01: the EXISTING alert runner evaluating a non-Binance market
 * (Coinbase BTC/USD) through the shared market layer.
 *
 * Fakes replace only persistence, the market reader (`readAlertFeed`), the
 * clock and the Web Push transport (a simulated sink — nothing is sent). The
 * Binance websocket is replaced by a recorder so the test proves it is never
 * asked for a canonical symbol. Planner, conditions, cadence, dedupe and
 * payload formatting are production code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyBaseLogger } from "fastify";
import { MaAlertRunner, anchorPeriodFor } from "../src/engine/maAlertRunner";
import { ProviderRegistry } from "../src/market/registry";
import { alertFeedStatus, forgetAlertFeedStatuses, pollEveryMs, type ReadAlertFeed } from "../src/alerts/alertFeeds";
import { INTERVAL_MS, type Candle, type Interval } from "../src/types/market";
import type { MaAlertRow } from "../src/types/maAlerts";
import type { PushMessage } from "../src/alerts/webPush";
import type { ResolvedSpotMarket } from "../src/engine/marketSource";

const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as FastifyBaseLogger;

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const SYMBOL = COINBASE.toUpperCase();
const H = INTERVAL_MS["1h"];
/** The newest bar in the default series closes at T. */
const T = Date.UTC(2026, 11, 17, 12, 0, 0);

function bar(openTime: number, close: number, interval: Interval = "1h"): Candle {
  return { symbol: "BTC-USD", interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: close, high: close + 1, low: close - 1, close, volume: 1 };
}
/** `count` hourly bars at 100 ending with the bar that closes at `closesAt`, the last at `lastClose`. */
function series(closesAt: number, lastClose: number, count = 50): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const open = closesAt - (count - i) * H;
    return bar(open, i === count - 1 ? lastClose : 100);
  });
}

function row(over: Partial<MaAlertRow> = {}): MaAlertRow {
  return {
    id: "a1", userId: "00000000-0000-4000-8000-000000000001",
    symbol: SYMBOL, timeframe: "1h", conditionKind: "price",
    maType: null, maLength: null, mode: null, ma2Type: null, ma2Length: null,
    targetPrice: 150, priceDirection: "cross_up",
    srSide: null, srPivotLength: null, srInvalidation: null,
    pivotType: null, pivotLevelName: null, pivotAnchor: null,
    rsiLength: null, rsiLevel: null, rsiMaLength: null,
    macdFast: null, macdSlow: null, macdSignal: null, indicatorTarget: null,
    stPeriod: null, stMultiplier: null, stAtrMethod: null,
    bbLength: null, bbMult: null, bbBand: null, bbMaType: null,
    stochKLength: null, stochKSmooth: null, stochDSmooth: null, stochLevel: null,
    adxDiLength: null, adxSmoothing: null, adxLevel: null,
    filters: null,
    filterRsiLength: null, filterRsiLevel: null, filterRsiSide: null,
    filterMaType: null, filterMaLength: null, filterMaSide: null,
    filterStPeriod: null, filterStMultiplier: null, filterStAtrMethod: null, filterStSide: null,
    nearMinPct: 0.2, nearMaxPct: 0.5,
    enabled: true, frequency: "once_per_bar_close", cooldownMin: 0, note: null,
    lastSide: "below", lastFiredAt: null, lastFiredBarTime: null, lastBarTime: null, completedAt: null,
    createdAt: new Date(T - 100 * H).toISOString(), updatedAt: new Date(T - 100 * H).toISOString(),
    canonicalInstrumentId: COINBASE, providerId: "coinbase-spot", priceBasis: "last",
    ...over,
  } as MaAlertRow;
}

const market = { kind: "crypto", venueLabel: "Coinbase", canonicalId: COINBASE } as unknown as ResolvedSpotMarket;

interface Read { canonicalId: string; interval: Interval; endMs: number; nowMs: number }

interface HarnessOptions {
  /** Shared across two runner instances to simulate a restart over the same database. */
  claims?: Set<string>;
  pushes?: PushMessage[];
  now?: number;
  embargoMs?: number;
  market?: ResolvedSpotMarket;
  keepStatuses?: boolean;
}

function harness(rows: MaAlertRow[], answer: (read: Read) => Candle[] | Error | Promise<Candle[]>,
  options: HarnessOptions = {}) {
  if (!options.keepStatuses) forgetAlertFeedStatuses();
  let now = options.now ?? T + 10_000;
  const pushes: PushMessage[] = options.pushes ?? [];
  const reads: Read[] = [];
  const subscribed: string[] = [];
  const claims = options.claims ?? new Set<string>();
  const readAlertFeed: ReadAlertFeed = async (_registry, canonicalId, interval, opts) => {
    const read = { canonicalId, interval, endMs: opts.endMs, nowMs: opts.nowMs };
    reads.push(read);
    const result = await answer(read);
    if (result instanceof Error) throw result;
    return { bars: result, market: options.market ?? market, embargoMs: options.embargoMs ?? 0 };
  };
  const runner = new MaAlertRunner(log, {
    listAlerts: async (opts) => rows.filter((r) => (!opts.symbol || r.symbol === opts.symbol.toUpperCase())
      && (!opts.timeframe || r.timeframe === opts.timeframe) && (!opts.activeOnly || (r.enabled && !r.completedAt))),
    recordEvaluation: async (input) => {
      const r = rows.find((c) => c.id === input.id)!;
      r.lastSide = input.side;
      r.lastBarTime = new Date(input.barTime).toISOString();
      if (input.fired) { r.lastFiredAt = new Date(now).toISOString(); r.lastFiredBarTime = new Date(input.barTime).toISOString(); }
    },
    createEvent: async () => undefined,
    claimDelivery: async (input: { occurrenceKey: string; id: string; side: "above" | "below" | null; barTime: number }) => {
      if (claims.has(input.occurrenceKey)) return false;
      claims.add(input.occurrenceKey);
      const r = rows.find((c) => c.id === input.id)!;
      r.lastSide = input.side;
      r.lastBarTime = new Date(input.barTime).toISOString();
      r.lastFiredAt = new Date(now).toISOString();
      r.lastFiredBarTime = new Date(input.barTime).toISOString();
      return true;
    },
    completeDelivery: async () => undefined,
    sendPush: async (message) => { pushes.push({ ...message }); return { sent: 1, failed: 0, pruned: 0 }; },
    now: () => now,
    registry: new ProviderRegistry(),
    readAlertFeed,
  });
  // The Binance websocket, replaced by a recorder: it must never be asked for a canonical market.
  (runner as unknown as { ws: unknown }).ws = {
    subscribe: (symbol: string, interval: string) => { subscribed.push(`${symbol}|${interval}`); },
    unsubscribe: () => undefined, close: () => undefined, on: () => undefined,
  };
  return {
    runner, pushes, reads, subscribed, rows,
    at(ms: number) { now = ms; },
    get now() { return now; },
  };
}

test("a fresh closed Coinbase bar fires exactly once, through the shared layer, never the Binance stream", async () => {
  const h = harness([row()], () => series(T, 200));
  await h.runner.syncFeeds();
  assert.deepEqual(h.subscribed, [], "no Binance subscription for a canonical market");
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 1);
  assert.equal(h.reads[0]!.canonicalId, COINBASE, "the exact id, never another venue");
  assert.equal(h.reads[0]!.interval, "1h");
  assert.match(h.pushes[0]!.title + h.pushes[0]!.body, /Coinbase/);
  assert.equal(h.pushes[0]!.url, `/chart?symbol=${encodeURIComponent(COINBASE)}&interval=1h`);
  assert.equal(alertFeedStatus(SYMBOL, "1h")?.state, "evaluating");

  // Polls before the next bar can close do not read; later polls that find the same bar do not fire.
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 1, "not due: no read");
  for (const later of [T + H + 6_000, T + H + 6_000 + pollEveryMs("1h")]) {
    h.at(later);
    await h.runner.pollCanonicalFeeds();
  }
  assert.ok(h.reads.length >= 2);
  assert.equal(h.pushes.length, 1, "the same bar never fires twice");
  h.runner.stop();
});

test("after an outage or restart a stale bar is skipped for good; the next fresh bar is evaluated", async () => {
  let bars = series(T, 200);
  const h = harness([row()], () => bars);
  await h.runner.syncFeeds();
  h.at(T + 3 * H); // restarted three hours after that bar closed
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0, "never fires on an old bar");
  const status = alertFeedStatus(SYMBOL, "1h");
  assert.equal(status?.state, "paused");
  assert.match(status!.message, /too long ago to act on/);

  // The venue publishes nothing newer: still nothing, still paused.
  h.at(T + 3 * H + pollEveryMs("1h"));
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0);
  assert.match(alertFeedStatus(SYMBOL, "1h")!.message, /No new 1h bar/);

  // A bar that has just closed below the target, then one that crosses it.
  h.at(T + 3 * H + 5_000 + 2 * pollEveryMs("1h"));
  bars = series(h.now - 5_000, 100);
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0);
  h.at(h.now + H);
  bars = series(h.now - 5_000, 200);
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 1, "a fresh crossing bar fires");
  h.runner.stop();
});

test("the bar still forming is never evaluated, even if a reader returns it", async () => {
  // Closed bars at 100 through T; a forming bar at 200 that opened at T.
  const h = harness([row()], () => [...series(T, 100), bar(T, 200)]);
  await h.runner.syncFeeds();
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0);
  assert.equal(alertFeedStatus(SYMBOL, "1h")?.lastBarTime, new Date(T - H).toISOString());
  h.runner.stop();
});

test("a read that fails evaluates nothing, says unavailable, and backs off", async () => {
  let fail = true;
  const h = harness([row()], () => (fail ? new Error("HTTP 503 from venue") : series(h.now - 5_000, 200)));
  await h.runner.syncFeeds();
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0);
  const status = alertFeedStatus(SYMBOL, "1h")!;
  assert.equal(status.state, "unavailable");
  assert.match(status.message, /cannot be read from this server just now/);
  assert.doesNotMatch(status.message, /503/, "provider text is detail, never the message");
  assert.equal(status.detail, "HTTP 503 from venue");

  const first = h.now;
  h.at(first + pollEveryMs("1h") - 1);
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 1, "no retry before the backoff");
  h.at(first + pollEveryMs("1h"));
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 2);
  // Second failure doubles the wait.
  const second = h.now;
  h.at(second + pollEveryMs("1h"));
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 2, "backoff grew");
  fail = false;
  h.at(second + 2 * pollEveryMs("1h"));
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 3);
  assert.equal(h.pushes.length, 1, "recovered: evaluates the bar that has just closed");
  assert.equal(alertFeedStatus(SYMBOL, "1h")?.state, "evaluating");
  h.runner.stop();
});

test("a higher-timeframe gate reads only bars closed by the evaluated bar's close, on the same market", async () => {
  const gated = row({ filters: [{ kind: "ma", side: "above", type: "sma", length: 2, timeframe: "4h" }] });
  const H4 = INTERVAL_MS["4h"];
  const h = harness([gated], (read) => read.interval === "1h"
    ? series(T, 200)
    // Ten 4h bars, the newest closing at or before endMs.
    : Array.from({ length: 10 }, (_, i) => bar(Math.floor(read.endMs / H4) * H4 - (10 - i) * H4, 100, "4h")));
  await h.runner.syncFeeds();
  await h.runner.pollCanonicalFeeds();
  const gate = h.reads.find((r) => r.interval === "4h");
  assert.ok(gate, "the gate is read through the shared layer");
  assert.equal(gate.canonicalId, COINBASE);
  assert.equal(gate.endMs, T, "bars closed by the evaluated bar's close, no later");
  assert.deepEqual(h.subscribed, []);
  h.runner.stop();
});

test("a Binance Spot alert still takes the websocket path", async () => {
  const h = harness([row({ id: "b1", symbol: "BTCUSDT", canonicalInstrumentId: null } as Partial<MaAlertRow>)], () => []);
  await h.runner.syncFeeds();
  assert.deepEqual(h.subscribed, ["BTCUSDT|1h"]);
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.length, 0, "the shared-layer reader is not used for Binance Spot");
  h.runner.stop();
});

// ── review fixes (REVIEW-O17-AL01) ──────────────────────────────────────────

/** Closed anchor bars by the reader's horizon, as `readSpotFeed` serves them. */
const closedBy = (bars: Candle[], read: Read) => bars.filter((b) => b.closeTime + 1 <= Math.min(read.endMs, read.nowMs));
function period(openTime: number, interval: Interval, high: number, low: number, close: number): Candle {
  return { symbol: "X", interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: close, high, low, close, volume: 1 };
}
/** A Traditional-P pivot alert: P = (H + L + C) / 3, touched when the bar's range spans it. */
const pivotRow = (anchor: string, over: Partial<MaAlertRow> = {}) => row({
  id: `pivot-${anchor}`, conditionKind: "pivot_level", pivotType: "Traditional", pivotLevelName: "P",
  pivotAnchor: anchor, mode: "touch", targetPrice: null, priceDirection: null, lastSide: null, ...over,
});

test("F1 stock: a 1h bar is judged against the previous 4h bucket, never the one that contains it", async () => {
  const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
  const H4 = INTERVAL_MS["4h"];
  const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);
  // Previous bucket: P = 100. The bucket that contains the evaluated bar: P = 120.
  const anchors = [period(T0 - H4, "4h", 101, 99, 100), period(T0, "4h", 110, 90, 100), period(T0 + H4, "4h", 130, 110, 120)];
  const barClose = T0 + 2 * H4; // the evaluated 1h bar is the last hour of the third bucket (P = 120)
  for (const [lastClose, fires] of [[120, false], [100, true]] as const) {
    const h = harness([pivotRow("4h", { symbol: AAPL.toUpperCase(), canonicalInstrumentId: AAPL, providerId: "alpaca-us-equities" })],
      (read) => read.interval === "4h" ? closedBy(anchors, read) : series(barClose, lastClose),
      { now: barClose + 15 * 60_000 + 10_000, embargoMs: 900_000,
        market: { kind: "equity", venueLabel: "Nasdaq", canonicalId: AAPL } as unknown as ResolvedSpotMarket });
    await h.runner.syncFeeds();
    await h.runner.pollCanonicalFeeds();
    assert.equal(h.pushes.length, fires ? 1 : 0,
      fires ? "the previous bucket's P (100) is touched" : "the containing bucket's P (120) must not be used");
    h.runner.stop();
  }
});

test("F1 crypto: the 23:00 bar is judged against the previous day, even when the refresh already holds its own day", async () => {
  const D = INTERVAL_MS["1d"];
  const day = Date.UTC(2026, 11, 16);
  const anchors = [period(day - 2 * D, "1d", 101, 99, 100), period(day - D, "1d", 101, 99, 100), period(day, "1d", 130, 110, 120)];
  const barClose = day + D; // 23:00–24:00 bar of `day`
  for (const [lastClose, fires] of [[120, false], [100, true]] as const) {
    const h = harness([pivotRow("1d")],
      (read) => read.interval === "1d" ? closedBy(anchors, read) : series(barClose, lastClose),
      { now: barClose + 10_000 });
    await h.runner.syncFeeds(); // at 00:00:10 the refresh holds `day` itself
    await h.runner.pollCanonicalFeeds();
    assert.equal(h.pushes.length, fires ? 1 : 0);
    h.runner.stop();
  }
});

test("F1 crypto: when the refresh lags and holds only older days, a 24/7 pivot alert stays shut", async () => {
  const D = INTERVAL_MS["1d"];
  const day = Date.UTC(2026, 11, 16);
  const anchors = [period(day - 3 * D, "1d", 101, 99, 100), period(day - 2 * D, "1d", 101, 99, 100)];
  const barClose = day + D;
  const h = harness([pivotRow("1d")], (read) => read.interval === "1d" ? anchors : series(barClose, 100),
    { now: barClose + 10_000 });
  await h.runner.syncFeeds();
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0, "yesterday's yesterday is not today's pivot");
  h.runner.stop();
});

test("F2: a hung provider does not hold back another provider's feeds", async () => {
  const KRAKEN = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";
  let release: (bars: Candle[]) => void = () => {};
  const hung = new Promise<Candle[]>((resolve) => { release = resolve; });
  const h = harness([
    row({ id: "k", symbol: KRAKEN.toUpperCase(), canonicalInstrumentId: KRAKEN, providerId: "kraken-spot" }),
    row({ id: "c" }),
  ], (read) => read.canonicalId === KRAKEN ? hung : series(T, 200));
  await h.runner.syncFeeds();
  const round = h.runner.pollCanonicalFeeds();
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(h.pushes.length, 1, "Coinbase fired while Kraken was still answering");
  // A later tick does not start a second Kraken read while the first is in flight.
  h.at(h.now + pollEveryMs("1h"));
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.reads.filter((r) => r.canonicalId === KRAKEN).length, 1);
  release(series(T, 200));
  await round;
  assert.equal(h.pushes.length, 2);
  h.runner.stop();
});

test("F3: a restart just after a bar closed does not notify twice", async () => {
  const rows = [row()];
  const claims = new Set<string>();
  const pushes: PushMessage[] = [];
  const first = harness(rows, () => series(T, 200), { claims, pushes, now: T + 10_000 });
  await first.runner.syncFeeds();
  await first.runner.pollCanonicalFeeds();
  assert.equal(pushes.length, 1);
  first.runner.stop();
  // A new process over the same rows and delivery claims, 20 s later: the bar is still fresh.
  const second = harness(rows, () => series(T, 200), { claims, pushes, now: T + 30_000 });
  await second.runner.syncFeeds();
  await second.runner.pollCanonicalFeeds();
  assert.equal(second.reads.length >= 1, true, "the restarted runner did read the bar");
  assert.equal(pushes.length, 1, "no second notification for the same bar");
  second.runner.stop();
});

test("F5: a feed stopped while its read is in flight leaves no status behind", async () => {
  let release: (bars: Candle[]) => void = () => {};
  const pending = new Promise<Candle[]>((resolve) => { release = resolve; });
  const h = harness([row()], () => pending);
  await h.runner.syncFeeds();
  const round = h.runner.pollCanonicalFeeds();
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  h.runner.stop();
  release(series(T, 200));
  await round;
  assert.equal(alertFeedStatus(SYMBOL, "1h"), null);
  assert.equal(h.pushes.length, 0);
});

test("F1 rule, Binance path too: the newest period closed when the bar opened; a forming row is never it", () => {
  const D = INTERVAL_MS["1d"];
  const day = Date.UTC(2026, 11, 16);
  const p = (openTime: number, close: number) => ({ open: close, high: close, low: close, close, openTime, closeTime: openTime + D - 1 });
  // Binance's candle store just after midnight: day-1, day (just closed), day+1 (forming).
  const rows = [p(day - D, 1), p(day, 2), p(day + D, 3)];
  // The 23:00 bar of `day`, evaluated a second after midnight: day-1, not `day` ("the row before the last").
  assert.equal(anchorPeriodFor(rows, day + D - 3_600_000, D, true)?.close, 1);
  // The 00:00 bar of day+1: `day`.
  assert.equal(anchorPeriodFor(rows, day + D, D, true)?.close, 2);
  // A session market takes the last one that closed, however long ago (Friday's for Monday).
  assert.equal(anchorPeriodFor([p(day - 3 * D, 7)], day + 9 * 3_600_000, D, false)?.close, 7);
  assert.equal(anchorPeriodFor([p(day - 3 * D, 7)], day + 9 * 3_600_000, D, true), undefined);
  // A replay period without times is taken as given.
  const given = [{ open: 1, high: 1, low: 1, close: 5, openTime: -Infinity, closeTime: -Infinity }];
  assert.equal(anchorPeriodFor(given, day, D, true)?.close, 5);
  assert.equal(anchorPeriodFor(undefined, day, D, true), undefined);
});

// ── R26-D1: weekly / monthly pivot anchors, folded from closed daily bars ──

test("R26-D1 crypto: a weekly pivot alert reads the previous ISO week, folded from 1d bars, never the forming one", async () => {
  const D = INTERVAL_MS["1d"];
  const mondayW = Date.UTC(2026, 11, 14); // ISO week W: Mon 14 – Sun 20 Dec 2026
  const mondayNext = mondayW + 7 * D;     // Mon 21 Dec: the evaluated 1h bar is its first hour
  // Week W−1: H 130, L 110, C 120 → P 120. Week W: H 110, L 90, C 100 → P 100.
  // The forming week (21 Dec) has P 200 and must never be read.
  const day = (openTime: number, high: number, low: number, close: number) => period(openTime, "1d", high, low, close);
  const daily = [
    ...Array.from({ length: 7 }, (_, i) => day(mondayW - 7 * D + i * D, i === 2 ? 130 : 115, i === 4 ? 110 : 112, 120)),
    ...Array.from({ length: 7 }, (_, i) => day(mondayW + i * D, i === 1 ? 110 : 105, i === 5 ? 90 : 95, 100)),
    day(mondayNext, 210, 190, 200),
  ];
  const barClose = mondayNext + H;
  for (const [lastClose, fires] of [[120, false], [100, true]] as const) {
    const h = harness([pivotRow("1w")],
      (read) => read.interval === "1d" ? closedBy(daily, read) : series(barClose, lastClose),
      { now: barClose + 10_000 });
    await h.runner.syncFeeds();
    await h.runner.pollCanonicalFeeds();
    assert.ok(h.reads.some((r) => r.interval === "1d"), "the weekly anchor is read as daily bars");
    assert.equal(h.pushes.length, fires ? 1 : 0, fires ? "week W's P (100) is touched" : "week W−1's P (120) is not this week's");
    if (fires) assert.match(h.pushes[0]!.body, /weekly pivots/);
    h.runner.stop();
  }
});

test("R26-D1 crypto: a week whose Sunday bar has not arrived is not a week — the alert stays shut", async () => {
  const D = INTERVAL_MS["1d"];
  const mondayW = Date.UTC(2026, 11, 14);
  const mondayNext = mondayW + 7 * D;
  const daily = Array.from({ length: 13 }, (_, i) => period(mondayW - 7 * D + i * D, "1d", 101, 99, 100)); // no Sun 20 Dec
  const barClose = mondayNext + H;
  const h = harness([pivotRow("1w")], (read) => read.interval === "1d" ? daily : series(barClose, 100),
    { now: barClose + 10_000 });
  await h.runner.syncFeeds();
  await h.runner.pollCanonicalFeeds();
  assert.equal(h.pushes.length, 0, "six days of week W, or week W−1, are not week W's pivots");
  h.runner.stop();
});

test("R26-D1: anchorPeriodFor on a calendar anchor uses the calendar edge", () => {
  const D = INTERVAL_MS["1d"];
  const dec1 = Date.UTC(2026, 11, 1);
  const nov = { open: 1, high: 1, low: 1, close: 11, openTime: Date.UTC(2026, 10, 1), closeTime: dec1 - 1 };
  const oct = { open: 1, high: 1, low: 1, close: 10, openTime: Date.UTC(2026, 9, 1), closeTime: Date.UTC(2026, 10, 1) - 1 };
  assert.equal(anchorPeriodFor([oct, nov], dec1 + 20 * D, "1M", true)?.close, 11);
  assert.equal(anchorPeriodFor([oct, nov], dec1 - D, "1M", true)?.close, 10, "30 Nov reads October");
  assert.equal(anchorPeriodFor([oct], dec1 + D, "1M", true), undefined, "October is not December's month");
  assert.equal(anchorPeriodFor([oct], dec1 + D, "1M", false)?.close, 10, "a session market takes the last closed");
});
