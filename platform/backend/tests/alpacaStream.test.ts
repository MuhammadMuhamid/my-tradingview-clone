/**
 * LIVE-01: Alpaca IEX real-time stream. Recorded/official-schema fixtures and a
 * local mock websocket server (`ws`, loopback only). No real key, no network.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ALPACA_IEX_STREAM_URL, alpacaStreamFailure, createAlpacaIexUpstream, createEquitySessionClock,
  equityDayBucketOpen, parseAlpacaStreamFrame,
} from "../src/market/alpacaStream";
import { LiveRelay, type LiveEvent } from "../src/market/liveRelay";
import type { MarketCalendarDay } from "../src/market/provider";
import { ChartModel, FakeClock, FakeUpstream, settle } from "./support/liveRelayFakes";
import { KEY, mockAlpaca, SECRET } from "./support/mockAlpaca";

// Messages exactly as documented in Alpaca's "Real-time Stock Pricing Data" schema.
const FIXTURES = {
  connected: `[{"T":"success","msg":"connected"}]`,
  authenticated: `[{"T":"success","msg":"authenticated"}]`,
  authFailed: `[{"T":"error","code":402,"msg":"auth failed"}]`,
  connectionLimit: `[{"T":"error","code":406,"msg":"connection limit exceeded"}]`,
  subscription: `[{"T":"subscription","trades":["AAPL"],"quotes":[],"bars":["AAPL"],"updatedBars":["AAPL"],"dailyBars":[],"statuses":[],"lulds":[],"corrections":[],"cancelErrors":[]}]`,
  trade: `[{"T":"t","S":"AAPL","i":96921,"x":"V","p":126.55,"s":1,"t":"2021-02-22T15:51:44.208Z","c":["@","I"],"z":"C"}]`,
  bar: `[{"T":"b","S":"SPY","o":388.985,"h":389.13,"l":388.975,"c":389.12,"v":49378,"t":"2021-02-22T19:15:00Z","n":461,"vw":389.062639}]`,
  updatedBar: `[{"T":"u","S":"SPY","o":388.985,"h":389.2,"l":388.975,"c":389.15,"v":49410,"t":"2021-02-22T19:15:00Z","n":463,"vw":389.07}]`,
  mixed: `[{"T":"t","S":"AAPL","i":1,"x":"V","p":127,"s":3,"t":"2021-02-22T15:51:45.5Z","c":["@"],"z":"C"},{"T":"q","S":"AAPL","bp":126.9}]`,
};

test("official frames parse into typed control messages, trades and minute bars", () => {
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.connected), [{ kind: "connected" }]);
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.authenticated), [{ kind: "authenticated" }]);
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.authFailed), [{ kind: "error", code: 402, message: "auth failed" }]);
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.subscription),
    [{ kind: "subscription", trades: ["AAPL"], bars: ["AAPL"], updatedBars: ["AAPL"] }]);
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.trade), [{ kind: "tick", tick: { kind: "trade", symbol: "AAPL",
    price: 126.55, size: 1, time: Date.parse("2021-02-22T15:51:44.208Z") } }]);
  assert.deepEqual(parseAlpacaStreamFrame(FIXTURES.bar), [{ kind: "tick", tick: { kind: "minute_bar", symbol: "SPY",
    time: Date.parse("2021-02-22T19:15:00Z"), open: 388.985, high: 389.13, low: 388.975, close: 389.12, volume: 49378 } }]);
  const updated = parseAlpacaStreamFrame(FIXTURES.updatedBar)[0]!;
  assert.equal(updated.kind === "tick" && updated.tick.kind === "minute_bar" && updated.tick.close, 389.15);
  assert.equal(parseAlpacaStreamFrame(FIXTURES.mixed).length, 1, "unmodelled message types (quotes) are dropped");
  assert.deepEqual(parseAlpacaStreamFrame("not json"), []);
  assert.equal(ALPACA_IEX_STREAM_URL, "wss://stream.data.alpaca.markets/v2/iex");
});

test("Alpaca error codes map to honest, key-free failures", () => {
  assert.equal(alpacaStreamFailure(402, "auth failed").code, "auth_failed");
  assert.equal(alpacaStreamFailure(402, "auth failed").fatal, true);
  assert.match(alpacaStreamFailure(406, "connection limit exceeded").message, /one live data connection per account/);
  assert.equal(alpacaStreamFailure(409, "insufficient subscription").code, "insufficient_subscription");
  assert.equal(alpacaStreamFailure(404, "auth timeout").fatal, false);
});

// ── session calendar: 16:01 ET, weekend, across the 2026-11-01 DST change ──────

/** Fri 2026-10-30 (EDT) and Mon 2026-11-02 (EST), as Alpaca's calendar would return them. */
const DAYS: MarketCalendarDay[] = [
  { date: "2026-10-30", open: "2026-10-30T13:30:00.000Z", close: "2026-10-30T20:00:00.000Z" },
  { date: "2026-11-02", open: "2026-11-02T14:30:00.000Z", close: "2026-11-02T21:00:00.000Z" },
];

function sessionClock(now: number) {
  const clock = createEquitySessionClock(async () => DAYS, { now: () => now });
  clock.setDays(DAYS);
  return clock;
}

test("market-closed classification at 16:01 ET and on the weekend, on both sides of DST", () => {
  const edt1601 = Date.UTC(2026, 9, 30, 20, 1);
  const est1601 = Date.UTC(2026, 10, 2, 21, 1);
  const saturday = Date.UTC(2026, 9, 31, 16, 0);
  const sundayAfterDst = Date.UTC(2026, 10, 1, 18, 0);
  const clock = sessionClock(edt1601);
  assert.deepEqual(clock.session(Date.UTC(2026, 9, 30, 19, 59)), { open: true }, "15:59 EDT is regular");
  assert.deepEqual(clock.session(edt1601), { open: false, reason: "Market closed (after hours)" });
  assert.deepEqual(clock.session(Date.UTC(2026, 10, 2, 20, 59)), { open: true }, "15:59 EST is regular");
  assert.deepEqual(clock.session(est1601), { open: false, reason: "Market closed (after hours)" });
  assert.deepEqual(clock.session(saturday), { open: false, reason: "Market closed" });
  assert.deepEqual(clock.session(sundayAfterDst), { open: false, reason: "Market closed" });
  // 09:29 EST on Monday is pre-market; 09:30 opens.
  assert.equal(clock.session(Date.UTC(2026, 10, 2, 14, 29)).open, false);
  assert.equal(clock.session(Date.UTC(2026, 10, 2, 14, 30)).open, true);
  assert.equal(createEquitySessionClock(async () => []).session(edt1601).open, null, "unknown before the calendar loads");
});

test("after-hours the relay says 'Market closed — last price at 15:59 ET', never live", async () => {
  const clock = new FakeClock(Date.UTC(2026, 10, 2, 20, 59, 30)); // Mon 15:59:30 EST
  const session = sessionClock(clock.now());
  const upstream = new FakeUpstream();
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX exchange only — not the whole US market",
    maxSymbols: 30, upstream, clock, flushDelayMs: 0, fetchMinutes: async () => [],
    session: (_s, now) => session.session(now), acceptMinute: (_s, t) => session.isRegular(t),
    dayBucketOpen: equityDayBucketOpen, staleAfterMs: 1e9 });
  const chart = new ChartModel();
  assert.ok(relay.subscribe("SPY", "1m", chart.apply).ok);
  await settle();
  upstream.last.ready();
  upstream.last.tick({ kind: "trade", symbol: "SPY", price: 500, size: 10, time: clock.now() });
  assert.equal(chart.lastStatus, "live:streaming");
  await clock.advance(90_000); // 16:01 ET
  upstream.last.alive();
  // An after-hours print is not drawn into the regular-session chart.
  upstream.last.tick({ kind: "trade", symbol: "SPY", price: 510, size: 10, time: clock.now() });
  assert.equal(chart.sorted().at(-1)!.close, 500);
  const status = chart.events.filter((event): event is Extract<LiveEvent, { type: "status" }> => event.type === "status").at(-1)!;
  assert.equal(status.status.state, "market_closed");
  assert.equal(status.status.reason, "Market closed (after hours) — last price at 15:59 ET");
  relay.close();
});

test("minute → interval aggregation respects the session boundary and the ET trading day", async () => {
  // Monday 2026-11-02 (EST). Trades at 09:29:50 (pre), 09:30:10, 09:44:59, 15:59:59, 16:00:01.
  const at = (h: number, m: number, s: number) => Date.UTC(2026, 10, 2, h + 5, m, s);
  const clock = new FakeClock(at(9, 29, 0));
  const session = sessionClock(clock.now());
  const upstream = new FakeUpstream();
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30, upstream, clock,
    flushDelayMs: 0, fetchMinutes: async () => [], session: (_s, now) => session.session(now),
    acceptMinute: (_s, t) => session.isRegular(t), dayBucketOpen: equityDayBucketOpen, staleAfterMs: 1e9 });
  const m15 = new ChartModel(), h1 = new ChartModel(), d1 = new ChartModel();
  relay.subscribe("SPY", "15m", m15.apply); relay.subscribe("SPY", "1h", h1.apply); relay.subscribe("SPY", "1d", d1.apply);
  await settle();
  upstream.last.ready();
  const trade = (time: number, price: number, size: number) =>
    upstream.last.tick({ kind: "trade", symbol: "SPY", price, size, time });
  trade(at(9, 29, 50), 90, 1);
  trade(at(9, 30, 10), 100, 2);
  trade(at(9, 44, 59), 105, 3);
  trade(at(15, 59, 59), 98, 4);
  trade(at(16, 0, 1), 200, 5);
  assert.deepEqual(m15.sorted().map((bar) => [bar.time, bar.open, bar.high, bar.close, bar.volume]), [
    [at(9, 30, 0), 100, 105, 105, 5], [at(15, 45, 0), 98, 98, 98, 4]]);
  // The 09:00 hour bucket holds only the regular-session minutes from 09:30.
  assert.deepEqual(h1.sorted().map((bar) => [bar.time, bar.open, bar.close, bar.volume]),
    [[at(9, 0, 0), 100, 105, 5], [at(15, 0, 0), 98, 98, 4]]);
  // The day bar is stamped 00:00 ET (05:00Z in EST), like Alpaca's own 1Day bar.
  assert.deepEqual(d1.sorted().map((bar) => [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]),
    [[Date.UTC(2026, 10, 2, 5), 100, 105, 98, 98, 9]]);
  assert.equal(equityDayBucketOpen(Date.UTC(2026, 9, 30, 15)), Date.UTC(2026, 9, 30, 4), "EDT day starts 04:00Z");
  // The provider's final minute bar replaces the trade-built one.
  upstream.last.tick({ kind: "minute_bar", symbol: "SPY", time: at(9, 30, 0), open: 100, high: 101, low: 99.5,
    close: 100.5, volume: 2 });
  assert.equal(m15.sorted()[0]!.low, 99.5);
  relay.close();
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("mock server: auth, subscribe, trades flow; a dropped socket reconnects with backoff and refills", async () => {
  const server = await mockAlpaca();
  const clock = new FakeClock(Date.UTC(2026, 11, 14, 15, 0, 30));
  const fetches: number[] = [];
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30,
    upstream: createAlpacaIexUpstream({ key: KEY, secret: SECRET, url: server.url, pingIntervalMs: 50 }),
    fetchMinutes: async (_s, start) => { fetches.push(start); return []; },
    session: () => ({ open: true }), flushDelayMs: 0, backoff: { baseMs: 40, maxMs: 200 }, watchdogMs: 20,
    staleAfterMs: 60_000, clock });
  const chart = new ChartModel();
  try {
    assert.ok(relay.subscribe("AAPL", "1m", chart.apply).ok);
    await waitFor(() => chart.lastStatus === "live:streaming", "live");
    await waitFor(() => server.frames.some((f) => f.includes("\"subscribe\"")), "subscribe frame");
    const subscribe = JSON.parse(server.frames.find((f) => f.includes("\"subscribe\""))!);
    assert.deepEqual(subscribe, { action: "subscribe", trades: ["AAPL"], bars: ["AAPL"], updatedBars: ["AAPL"] });
    const now = new Date(clock.now()).toISOString();
    server.sockets[0]!.send(JSON.stringify([{ T: "t", S: "AAPL", i: 1, x: "V", p: 190.5, s: 7, t: now, c: ["@"], z: "C" }]));
    await waitFor(() => chart.events.some((e) => e.type === "bar" && e.bar.close === 190.5), "trade bar");

    // The provider drops the connection.
    server.sockets[0]!.terminate();
    await waitFor(() => chart.lastStatus.startsWith("reconnecting"), "reconnecting");
    await clock.advance(19);
    assert.equal(server.connections, 1, "the reconnect waited for its backoff");
    await clock.advance(21);
    await waitFor(() => server.connections === 2, "second connection");
    await waitFor(() => chart.lastStatus === "reconnecting:backfilling", "refilling");
    await clock.advance(30_000 - 40);
    await waitFor(() => chart.lastStatus === "live:streaming", "live again");
    // The symbol set is re-subscribed on the new connection.
    await waitFor(() => server.frames.filter((f) => f.includes("\"subscribe\"")).length === 2, "re-subscribe");
    assert.ok(chart.statuses.includes("reconnecting:backfilling"), "the gap is refilled before live");
    assert.ok(fetches.length >= 2, "REST gap fill ran after the reconnect");
    // Keys travel in the auth frame only — never in any event a viewer sees.
    const seen = JSON.stringify(chart.events);
    assert.ok(!seen.includes(KEY) && !seen.includes(SECRET));
  } finally { relay.close(); await server.close(); }
});

test("mock server: a rejected key is 'unavailable' with the reason, and is not retried in a loop", async () => {
  const server = await mockAlpaca();
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30,
    upstream: createAlpacaIexUpstream({ key: "PKWRONG", secret: "wrong", url: server.url }),
    fetchMinutes: async () => [], session: () => ({ open: true }), flushDelayMs: 0,
    backoff: { baseMs: 10, maxMs: 20 }, fatalRetryMs: 60_000 });
  const chart = new ChartModel();
  try {
    relay.subscribe("AAPL", "1m", chart.apply);
    await waitFor(() => chart.lastStatus === "unavailable:auth_failed", "auth failure");
    const status = chart.events.filter((e): e is Extract<LiveEvent, { type: "status" }> => e.type === "status").at(-1)!;
    assert.match(status.status.reason, /Alpaca rejected the API key/);
    assert.ok(!status.status.reason.includes("PKWRONG"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(server.connections, 1, "no retry storm after a fatal answer");
  } finally { relay.close(); await server.close(); }
});

test("mock server: Alpaca's one-connection limit (406) is said plainly", async () => {
  const server = await mockAlpaca();
  server.mode = "limit";
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30,
    upstream: createAlpacaIexUpstream({ key: KEY, secret: SECRET, url: server.url }),
    fetchMinutes: async () => [], session: () => ({ open: true }), flushDelayMs: 0, fatalRetryMs: 60_000 });
  const chart = new ChartModel();
  try {
    relay.subscribe("AAPL", "1m", chart.apply);
    await waitFor(() => chart.lastStatus === "unavailable:connection_limit", "connection limit");
    const status = chart.events.filter((e): e is Extract<LiveEvent, { type: "status" }> => e.type === "status").at(-1)!;
    assert.match(status.status.reason, /one live data connection per account/);
  } finally { relay.close(); await server.close(); }
});

test("F8: while the calendar cannot load, the relay says so (not live) and the load is retried with backoff", async () => {
  const clock = new FakeClock(Date.UTC(2026, 10, 2, 15, 0)); // Mon 10:00 EST
  let loads = 0;
  let failing = true;
  const session = createEquitySessionClock(async () => {
    loads += 1;
    if (failing) throw new Error("calendar down");
    return DAYS;
  }, { now: () => clock.now() });
  const upstream = new FakeUpstream();
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30, upstream, clock,
    flushDelayMs: 0, fetchMinutes: async () => [], prepare: () => session.prepare(),
    session: (_s, now) => session.session(now), acceptMinute: (_s, t) => session.isRegular(t),
    dayBucketOpen: equityDayBucketOpen, staleAfterMs: 1e9, watchdogMs: 1_000 });
  const chart = new ChartModel();
  assert.ok(relay.subscribe("SPY", "1m", chart.apply).ok);
  await settle();
  upstream.last.ready();
  upstream.last.tick({ kind: "trade", symbol: "SPY", price: 500, size: 1, time: clock.now() + 1_000 });
  assert.equal(chart.lastStatus, "reconnecting:session_unknown", "ticks are being dropped, so the chip must not say live");
  const status = chart.events.filter((event): event is Extract<LiveEvent, { type: "status" }> => event.type === "status").at(-1)!;
  assert.match(status.status.reason, /calendar could not be loaded/);
  await clock.advance(60_000); // 60 watchdog ticks, each computing a status
  assert.ok(loads <= 6, `the calendar is not re-read on every status computation (loads=${loads})`);
  failing = false;
  await clock.advance(5 * 60_000);
  assert.equal(chart.lastStatus, "live:streaming", "once the calendar loads the stream is live again");
  relay.close();
});
