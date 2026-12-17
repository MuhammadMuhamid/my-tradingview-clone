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
import { MaAlertRunner } from "../src/engine/maAlertRunner";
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

function harness(rows: MaAlertRow[], answer: (read: Read) => Candle[] | Error) {
  forgetAlertFeedStatuses();
  let now = T + 10_000;
  const pushes: PushMessage[] = [];
  const reads: Read[] = [];
  const subscribed: string[] = [];
  const claims = new Set<string>();
  const readAlertFeed: ReadAlertFeed = async (_registry, canonicalId, interval, options) => {
    const read = { canonicalId, interval, endMs: options.endMs, nowMs: options.nowMs };
    reads.push(read);
    const result = answer(read);
    if (result instanceof Error) throw result;
    return { bars: result, market, embargoMs: 0 };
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
