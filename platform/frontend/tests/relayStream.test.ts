/**
 * LIVE-01: server-relayed live data in the browser (stocks/ETFs via Alpaca
 * IEX, FX via OANDA practice). A fake EventSource; nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describeRelayStatus, isRelayDescriptor, relayBadgeShown, relayRetryDelayMs, RelayStreamRegistry, type EventSourceLike, type RelayDescriptor,
  type RelayStatus, type StreamScheduler,
} from "../lib/marketStream";
import { subscribeCanonicalMarket, type CanonicalMarketEvent } from "../lib/canonicalMarketStream";
import {
  canonicalCandleStreamSupported, heldWindow, mergeLiveBarsInto, relayPollSuppressed, spliceRelayBarsInto, type HeldWindow,
} from "../lib/useCandleHistory";
import type { Candle } from "../lib/types";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const MIN = 60_000;

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  onerror: ((event: unknown) => void) | null = null;
  onopen: ((event: unknown) => void) | null = null;
  closed = false;
  private readonly handlers = new Map<string, ((event: { data: string }) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  close(): void { this.closed = true; this.readyState = 2; }
  emit(type: string, data: unknown): void {
    this.readyState = 1;
    for (const fn of this.handlers.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
  fail(readyState: 0 | 2): void { this.readyState = readyState; this.onerror?.({}); }
}

function fakeScheduler(): StreamScheduler & { flush: () => void } {
  const timers = new Map<number, () => void>();
  let id = 0;
  return {
    now: () => 0,
    setTimeout: (fn) => { timers.set(++id, fn); return id; },
    clearTimeout: (handle) => { timers.delete(handle as number); },
    setInterval: () => 0, clearInterval: () => {},
    flush: () => { for (const [key, fn] of [...timers]) { timers.delete(key); fn(); } },
  };
}

function setup(maxStreams?: number) {
  const sources: FakeEventSource[] = [];
  const scheduler = fakeScheduler();
  const registry = new RelayStreamRegistry({ create: (url) => { const s = new FakeEventSource(url); sources.push(s); return s; },
    scheduler, maxStreams });
  return { sources, scheduler, registry };
}

function descriptor(over: Partial<RelayDescriptor["relay"]> = {}): RelayDescriptor {
  return { contractVersion: "market.v1", canonicalId: AAPL, providerId: "alpaca-us-equities", providerSymbol: "AAPL",
    interval: "5m", transport: "relay", relay: { path: `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=5m`,
      available: true, feed: "IEX exchange only — not the whole US market",
      status: status("reconnecting", "connecting", "Connecting to IEX…"), ...over } };
}

function status(state: RelayStatus["state"], reasonCode: string, reason: string, lastUpdateAt: number | null = null): RelayStatus {
  return { state, reasonCode, reason, lastUpdateAt, feed: "IEX exchange only — not the whole US market", delaySeconds: 0 };
}

test("one EventSource per instrument/interval is shared by every pane, and closed after the last leaves", () => {
  const { sources, scheduler, registry } = setup();
  const path = "/api/market/v1/live/x?interval=1m";
  const a: string[] = [], b: string[] = [];
  const releaseA = registry.subscribe(path, { onBar: (_i, bar) => a.push(`bar:${bar.close}`) }, { since: 1_000 });
  const releaseB = registry.subscribe(path, { onBar: (_i, bar) => b.push(`bar:${bar.close}`),
    onStatus: (s) => b.push(s.state) });
  assert.equal(sources.length, 1);
  assert.equal(sources[0]!.url, `${path}&since=1000`, "the newest held bar is sent for an exact join");
  sources[0]!.emit("status", status("live", "streaming", "Streaming"));
  sources[0]!.emit("bar", { interval: "1m", bar: { time: 0, open: 1, high: 1, low: 1, close: 1, volume: 1, providerTime: 0, final: false } });
  assert.deepEqual(a, ["bar:1"]);
  assert.deepEqual(b, ["live", "bar:1"]);
  const late: string[] = [];
  registry.subscribe(path, { onStatus: (s) => late.push(s.state) })();
  assert.deepEqual(late, ["live"], "a late joiner is told the current state at once");
  releaseA(); releaseB();
  scheduler.flush();
  assert.equal(sources[0]!.closed, true);
  assert.equal(registry.activeStreams, 0);
});

test("a dropped connection to this app reads 'Reconnecting…'; one the browser gave up on is recreated, blaming nobody", () => {
  const { sources, registry } = setup();
  const seen: RelayStatus[] = [];
  registry.subscribe("/p?interval=1m", { onStatus: (s) => seen.push(s) });
  sources[0]!.emit("status", status("live", "streaming", "Streaming", 123));
  sources[0]!.fail(0);
  assert.equal(seen.at(-1)!.state, "reconnecting");
  assert.equal(seen.at(-1)!.lastUpdateAt, 123, "the last update time survives a reconnect");
  sources[0]!.fail(2);
  assert.equal(seen.at(-1)!.state, "reconnecting");
  assert.equal(seen.at(-1)!.reasonCode, "relay_retrying");
});

test("F4: an HTTP error (backend restart) closes the EventSource; it is recreated with backoff from the newest bar", () => {
  const { sources, registry, scheduler } = setup();
  const seen: RelayStatus[] = [];
  const bars: number[] = [];
  registry.subscribe("/p?interval=1m", { onStatus: (s) => seen.push(s), onBar: (_i, bar) => bars.push(bar.time) }, { since: 1_000 });
  sources[0]!.emit("status", status("live", "streaming", "Streaming", 123));
  sources[0]!.emit("bar", { interval: "1m", bar: { time: 120_000, open: 1, high: 1, low: 1, close: 1, volume: 1, providerTime: 0, final: false } });
  sources[0]!.fail(2); // the proxy answered 502 while the backend restarted
  const said = seen.at(-1)!;
  assert.equal(said.state, "reconnecting");
  assert.doesNotMatch(said.reason, /signed out|too many|reload the page/i, "an EventSource cannot tell why; nothing is blamed");
  assert.match(said.reason, /retrying in \d+ s/);
  assert.equal(sources[0]!.closed, true);
  assert.equal(sources.length, 1, "not recreated in a tight loop");
  scheduler.flush();
  assert.equal(sources.length, 2, "recreated after the backoff");
  assert.equal(sources[1]!.url, "/p?interval=1m&since=120000", "resumes from the newest bar received");
  sources[1]!.emit("status", status("live", "streaming", "Streaming", 456));
  sources[1]!.emit("bar", { interval: "1m", bar: { time: 180_000, open: 1, high: 1, low: 1, close: 1, volume: 1, providerTime: 0, final: false } });
  assert.equal(seen.at(-1)!.state, "live");
  assert.deepEqual(bars, [120_000, 180_000]);
  // A stale callback from the old source is ignored.
  sources[0]!.emit("bar", { interval: "1m", bar: { time: 999, open: 1, high: 1, low: 1, close: 1, volume: 1, providerTime: 0, final: false } });
  assert.deepEqual(bars, [120_000, 180_000]);
});

test("F4: retry delay doubles from 5 s to a 60 s cap with jitter; a market with no keys is not retried", () => {
  assert.equal(relayRetryDelayMs(1, () => 1), 5_000);
  assert.equal(relayRetryDelayMs(2, () => 1), 10_000);
  assert.equal(relayRetryDelayMs(10, () => 1), 60_000);
  assert.equal(relayRetryDelayMs(10, () => 0), 30_000);
  const { sources, registry, scheduler } = setup();
  const seen: RelayStatus[] = [];
  registry.subscribe("/p?interval=1m", { onStatus: (s) => seen.push(s) });
  sources[0]!.emit("status", status("needs_connection", "credentials_missing", "Needs your connection — add your free Alpaca account"));
  sources[0]!.fail(2);
  scheduler.flush();
  assert.equal(sources.length, 1);
  assert.equal(seen.at(-1)!.state, "needs_connection");
});

test("F9: a stream in its release grace period does not count against the tab budget", () => {
  const { sources, registry } = setup(1);
  const release = registry.subscribe("/a?interval=1m", {});
  release(); // lingering for its 2 s grace
  const seen: RelayStatus[] = [];
  registry.subscribe("/b?interval=1m", { onStatus: (s) => seen.push(s) });
  assert.equal(seen.find((s) => s.reasonCode === "tab_limit"), undefined);
  assert.equal(sources[0]!.closed, true, "the lingering stream was closed to make room");
  assert.equal(registry.activeStreams, 1);
});

test("a refusal the server explained stays on screen while the browser waits to retry", () => {
  const { sources, registry } = setup();
  const seen: RelayStatus[] = [];
  registry.subscribe("/p?interval=1m", { onStatus: (s) => seen.push(s) });
  sources[0]!.emit("status", status("unavailable", "symbol_limit", "Alpaca's free plan streams at most 30 symbols at once", null));
  sources[0]!.fail(0); // the server ended the stream with `retry: 60000`
  assert.equal(seen.at(-1)!.reasonCode, "symbol_limit", "not replaced by a generic 'reconnecting'");
  sources[0]!.emit("status", status("live", "streaming", "Streaming", 456));
  assert.equal(seen.at(-1)!.state, "live", "a new status from the server replaces it");
});

test("the tab's relay budget is bounded and says so", () => {
  const { registry } = setup(1);
  registry.subscribe("/a?interval=1m", {});
  const seen: RelayStatus[] = [];
  registry.subscribe("/b?interval=1m", { onStatus: (s) => seen.push(s) });
  assert.equal(seen[0]!.reasonCode, "tab_limit");
  assert.equal(registry.activeStreams, 1);
});

test("badge words: Live, Reconnecting…, Market closed, Delayed N min, Unavailable — reason, Needs your connection", () => {
  const at = Date.UTC(2026, 11, 14, 20, 59);
  assert.equal(describeRelayStatus(status("live", "streaming", "Streaming", at)).label, "● Live");
  assert.match(describeRelayStatus(status("live", "streaming", "Streaming", at)).detail, /IEX exchange only — not the whole US market\. Last update /);
  assert.equal(relayBadgeShown(status("live", "streaming", "Streaming", at)), false, "plain streaming draws no badge");
  const gap = status("live", "gap_unfilled", "Streaming, but some recent bars could not be loaded from the provider yet; retrying.", at);
  assert.equal(relayBadgeShown(gap), true);
  assert.equal(describeRelayStatus(gap).label, "Live — recent bars missing");
  assert.equal(describeRelayStatus(gap).tone, "warn");
  assert.equal(relayBadgeShown(status("market_closed", "session_closed", "Market closed")), true);
  assert.equal(describeRelayStatus(status("reconnecting", "stale", "No data for 40 s")).label, "Reconnecting…");
  assert.equal(describeRelayStatus(status("reconnecting", "subscription_refresh", "The live symbol list changed.")).label,
    "Updating live feed…");
  assert.equal(describeRelayStatus(status("reconnecting", "connecting", "Connecting")).label, "Connecting…");
  const closed = describeRelayStatus(status("market_closed", "session_closed", "Market closed (after hours) — last price at 15:59 ET", at), at + 60_000);
  // DATA-06: closed says when the last price was, on the chip itself (same day: the time).
  assert.match(closed.label, /^Market closed — last price \d{1,2}:\d{2}/);
  assert.equal(closed.tone, "closed", "closed is not a warning");
  assert.match(closed.detail, /last price at 15:59 ET/);
  // Across a weekend the day is named as well.
  assert.match(describeRelayStatus(status("market_closed", "session_closed", "FX market closed", at), at + 2 * 86_400_000).label,
    /^Market closed — last price [A-Za-z]+\.? \d{1,2}:\d{2}/);
  assert.equal(describeRelayStatus(status("market_closed", "session_closed", "Market closed")).label, "Market closed",
    "no time is invented when none was received");
  assert.equal(describeRelayStatus({ ...status("delayed", "delayed", "Delayed"), delaySeconds: 900 }).label, "Delayed 15 min");
  assert.equal(describeRelayStatus(status("unavailable", "auth_failed", "Alpaca rejected the API key.")).label,
    "Unavailable — Alpaca rejected the API key.");
  assert.equal(describeRelayStatus(status("needs_connection", "credentials_missing",
    "Needs your connection — add your free Alpaca account")).label, "Needs your connection — add your free Alpaca account");
});

test("a 'needs connection' descriptor reports its status and opens nothing", () => {
  const { sources, registry } = setup();
  const seen: RelayStatus[] = [];
  const events: CanonicalMarketEvent[] = [];
  const d = descriptor({ available: false, path: null,
    status: status("needs_connection", "credentials_missing", "Needs your connection — add your free Alpaca account") });
  assert.ok(isRelayDescriptor(d));
  subscribeCanonicalMarket(d, "candle", "5m", { onEvent: (e) => events.push(e), onRelayStatus: (s) => seen.push(s) }, registry);
  assert.equal(sources.length, 0, "no failing request");
  assert.equal(seen[0]!.state, "needs_connection");
  assert.deepEqual(events, [], "no fake prices");
});

test("stocks, ETFs and FX ask for the relay on its intervals; crypto keeps its own rules", () => {
  assert.equal(canonicalCandleStreamSupported(AAPL, "5m"), true);
  assert.equal(canonicalCandleStreamSupported("instrument:v1:ARCA:etf:SPY:USD:USD:cash", "1d"), true);
  assert.equal(canonicalCandleStreamSupported("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", "1h"), true);
  assert.equal(canonicalCandleStreamSupported(AAPL, "1w" as never), false);
  assert.equal(canonicalCandleStreamSupported("instrument:v1:CME:future:ES:USD:USD:dated-20261218", "1m"), false,
    "futures are not relayed and are not silently substituted");
});

function bar(time: number, close: number): Candle {
  return { symbol: AAPL, interval: "5m", openTime: time, closeTime: time + 5 * MIN - 1, open: close, high: close,
    low: close, close, volume: 1 };
}

test("history → live → disconnect → gap snapshot → live: the chart joins with no gap and no duplicate", () => {
  const { sources, registry } = setup();
  const T = Date.UTC(2026, 11, 14, 15, 0);
  const now = T + 12 * MIN;
  let held: HeldWindow = heldWindow([bar(T, 100), bar(T + 5 * MIN, 101), bar(T + 10 * MIN, 102)],
    { symbol: AAPL, interval: "5m", bars: 300 }, now);
  subscribeCanonicalMarket(descriptor(), "candle", "5m", {
    since: held.candles.at(-1)!.openTime,
    onEvent: (event) => {
      if (event.kind === "candles") held = spliceRelayBarsInto(held, event.candles);
      if (event.kind === "candle") held = mergeLiveBarsInto(held, null, event.candle);
    },
  }, registry);
  const source = sources[0]!;
  assert.match(source.url, new RegExp(`since=${T + 10 * MIN}$`));
  const relayBar = (time: number, close: number) => ({ time, open: close, high: close, low: close, close, volume: 2,
    providerTime: time, final: false });
  // Join: the server's snapshot replaces the forming historical bar.
  source.emit("bars", { interval: "5m", bars: [relayBar(T + 10 * MIN, 102.5)] });
  assert.deepEqual(held.candles.map((c) => [c.openTime, c.close]), [[T, 100], [T + 5 * MIN, 101], [T + 10 * MIN, 102.5]]);
  // Live.
  source.emit("bar", { interval: "5m", bar: relayBar(T + 10 * MIN, 103) });
  assert.equal(held.candles.at(-1)!.close, 103);
  // Disconnect, then the server's refilled gap (two buckets later) arrives as one snapshot.
  source.fail(0);
  source.emit("bars", { interval: "5m", bars: [relayBar(T + 10 * MIN, 104), relayBar(T + 15 * MIN, 105), relayBar(T + 20 * MIN, 106)] });
  // Live resumes on the repaired series.
  source.emit("bar", { interval: "5m", bar: relayBar(T + 20 * MIN, 107) });
  const times = held.candles.map((c) => c.openTime);
  assert.deepEqual(times, [T, T + 5 * MIN, T + 10 * MIN, T + 15 * MIN, T + 20 * MIN], "contiguous, no duplicate");
  assert.deepEqual(held.candles.slice(2).map((c) => c.close), [104, 105, 107]);
  // A bar for another interval never lands in this pane.
  source.emit("bar", { interval: "1m", bar: relayBar(T + 21 * MIN, 999) });
  assert.equal(held.candles.at(-1)!.close, 107);
});

test("a snapshot older than the held tail cannot truncate the window", () => {
  const T = Date.UTC(2026, 11, 14, 15, 0);
  const held = heldWindow([bar(T, 1), bar(T + 5 * MIN, 2)], { symbol: AAPL, interval: "5m", bars: 300 }, T + 6 * MIN);
  assert.equal(spliceRelayBarsInto(held, [bar(T, 9)]), held);
});

test("a sparse relay snapshot preserves the held history inside its missing slots", () => {
  const t = Date.UTC(2026, 11, 14, 15, 0);
  const held = heldWindow([bar(t, 1), bar(t + 5 * MIN, 2)], { symbol: AAPL, interval: "5m", bars: 300 }, t + 6 * MIN);
  const joined = spliceRelayBarsInto(held, [bar(t, 10), bar(t + 10 * MIN, 30)]);
  assert.deepEqual(joined.candles.map((c) => c.close), [10, 2, 30]);
});

test("F3: the REST tail poll keeps running while the relay says recent bars are missing", () => {
  assert.equal(relayPollSuppressed(status("live", "streaming", "Streaming")), true, "a current relay needs no poll");
  assert.equal(relayPollSuppressed(status("live", "gap_unfilled", "Streaming, but some recent bars could not be loaded")), false,
    "live with a hole is not current: poll until the repaired snapshot arrives");
  assert.equal(relayPollSuppressed(status("market_closed", "session_closed", "Market closed")), true);
  assert.equal(relayPollSuppressed(status("reconnecting", "backfilling", "Refilling")), false);
  assert.equal(relayPollSuppressed(null), false);
  assert.equal(relayBadgeShown(status("live", "gap_unfilled", "x")), true, "the chip says recent bars are missing");
});
