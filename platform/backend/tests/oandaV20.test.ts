/**
 * LIVE-01: OANDA v20 practice candles, pricing and pricing stream. Official-
 * schema fixtures and a loopback mock HTTP server. No real token, no network.
 */
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  configuredOandaPracticeAdapter, createOandaPricingUpstream, createOandaV20Http, fxDayBucketOpen, fxSession,
  type OandaHttp, oandaPracticeCredentials, oandaReadUrl, oandaTime, parseOandaCandles, parseOandaStreamLine,
} from "../src/market/oandaV20";
import { oandaFxPracticeAdapter, ibkrFuturesPaperAdapter } from "../src/market/officialTraditionalAdapters";
import { LiveRelay, type LiveEvent } from "../src/market/liveRelay";
import { ChartModel } from "./support/liveRelayFakes";

const TOKEN = "fixture-practice-token-0000-never-real";
const ACCOUNT = "101-004-1234567-001";

// GET /v3/instruments/EUR_USD/candles?granularity=M1&price=M — the documented response shape.
const CANDLES = {
  instrument: "EUR_USD", granularity: "M1",
  candles: [
    { complete: true, volume: 12, time: "2026-12-14T15:00:00.000000000Z", mid: { o: "1.09710", h: "1.09720", l: "1.09700", c: "1.09715" } },
    { complete: true, volume: 9, time: "2026-12-14T15:01:00.000000000Z", mid: { o: "1.09715", h: "1.09730", l: "1.09712", c: "1.09728" } },
    { complete: false, volume: 3, time: "2026-12-14T15:02:00.000000000Z", mid: { o: "1.09728", h: "1.09731", l: "1.09725", c: "1.09730" } },
  ],
};
const PRICE_LINE = JSON.stringify({ type: "PRICE", time: "2026-12-14T15:02:17.960449532Z",
  bids: [{ price: "1.09725", liquidity: 10000000 }], asks: [{ price: "1.09735", liquidity: 10000000 }],
  closeoutBid: "1.09710", closeoutAsk: "1.09750", status: "tradeable", tradeable: true, instrument: "EUR_USD" });
const HEARTBEAT_LINE = `{"type":"HEARTBEAT","time":"2026-12-14T15:02:20.163791738Z"}`;

test("candles parse with the forming (complete=false) last candle flagged, not dropped", () => {
  const bars = parseOandaCandles(CANDLES, "EUR_USD", "1m", "mid");
  assert.equal(bars.length, 3);
  assert.deepEqual(bars.map((bar) => bar.complete), [true, true, false]);
  assert.deepEqual(bars[0], { symbol: "EUR_USD", interval: "1m", openTime: Date.UTC(2026, 11, 14, 15, 0),
    closeTime: Date.UTC(2026, 11, 14, 15, 1) - 1, open: 1.0971, high: 1.0972, low: 1.097, close: 1.09715,
    volume: 12, complete: true });
  assert.equal(oandaTime("2026-12-14T15:02:17.960449532Z"), Date.UTC(2026, 11, 14, 15, 2, 17, 960));
});

test("pricing stream lines: PRICE and HEARTBEAT parse; anything else is ignored", () => {
  assert.deepEqual(parseOandaStreamLine(PRICE_LINE), { kind: "price", instrument: "EUR_USD",
    time: Date.UTC(2026, 11, 14, 15, 2, 17, 960), bid: 1.09725, ask: 1.09735, tradeable: true });
  assert.deepEqual(parseOandaStreamLine(HEARTBEAT_LINE), { kind: "heartbeat", time: Date.UTC(2026, 11, 14, 15, 2, 20, 163) });
  assert.equal(parseOandaStreamLine("{\"type\":\"OTHER\"}"), null);
  assert.equal(parseOandaStreamLine("garbage"), null);
  const closed = parseOandaStreamLine(PRICE_LINE.replace("\"tradeable\":true", "\"tradeable\":false")
    .replace("\"status\":\"tradeable\"", "\"status\":\"non-tradeable\""));
  assert.equal(closed?.kind === "price" && closed.tradeable, false);
});

test("weekend and non-tradeable prices are market_closed; DST-safe 17:00 New York day buckets", () => {
  const saturday = Date.UTC(2026, 11, 12, 15);
  const monday = Date.UTC(2026, 11, 14, 15);
  assert.deepEqual(fxSession(saturday, null), { open: false, reason: "FX market closed" });
  assert.deepEqual(fxSession(monday, false).open, false, "OANDA's tradeable flag wins");
  assert.deepEqual(fxSession(monday, true), { open: true });
  assert.equal(fxSession(Date.UTC(2026, 11, 13, 22, 10), null).open, true, "Sunday 17:10 New York is open");
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 11, 14, 15)), Date.UTC(2026, 11, 13, 22), "EST: 17:00 = 22:00Z");
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 6, 14, 22, 30)), Date.UTC(2026, 6, 14, 21), "EDT: 17:00 = 21:00Z");
});

test("credentials come from the two env names, both or neither", () => {
  assert.equal(oandaPracticeCredentials({}), null);
  assert.equal(oandaPracticeCredentials({ OANDA_PRACTICE_TOKEN: TOKEN }), null);
  assert.equal(oandaPracticeCredentials({ OANDA_PRACTICE_ACCOUNT_ID: ACCOUNT }), null);
  assert.deepEqual(oandaPracticeCredentials({ OANDA_PRACTICE_TOKEN: TOKEN, OANDA_PRACTICE_ACCOUNT_ID: ACCOUNT }),
    { token: TOKEN, accountId: ACCOUNT });
});

test("without credentials the catalog stub stays as it is (unsupported, no request); with them it reads practice data", async () => {
  const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, null);
  assert.equal(adapter, oandaFxPracticeAdapter, "the stub already says it needs a connection");
  assert.equal(adapter.candles.availability.support, "unsupported");
  assert.equal(adapter.ticker.availability.support, "unsupported");
  const calls: string[] = [];
  const fake: OandaHttp = {
    candles: async (instrument, interval) => { calls.push(`candles ${instrument} ${interval}`); return []; },
    pricing: async (instruments) => { calls.push(`pricing ${instruments.join(",")}`); return []; },
  };
  const configured = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fake);
  assert.equal(configured.candles.availability.support, "supported");
  assert.equal(configured.candles.stream.support, "unsupported", "live data goes through the server relay only");
  await configured.candles.fetch("EUR_USD", "1h", 0, 3_600_000);
  assert.deepEqual(calls, ["candles EUR_USD 1h"]);
  assert.equal(configuredOandaPracticeAdapter(ibkrFuturesPaperAdapter, null), ibkrFuturesPaperAdapter,
    "every other adapter passes through untouched");
});

test("F1: with credentials configured the catalog no longer says \"needs your connection\"", async () => {
  const fake: OandaHttp = { candles: async () => [], pricing: async () => [] };
  const stubRows = await oandaFxPracticeAdapter.catalog.list();
  assert.ok(stubRows.every((row) => row.fx?.feed.status === "needs_connection"), "the unconfigured stub still asks for a connection");
  const configured = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, fake);
  const rows = [...await configured.catalog.list(), ...await configured.catalog.metadata(["EUR_USD"])];
  assert.ok(rows.length > 1);
  for (const row of rows) {
    assert.equal(row.fx?.feed.status, "provider_indicative", row.listing.providerSymbol);
    assert.doesNotMatch(row.fx!.feed.label, /not connected/i);
    assert.match(row.fx!.feed.label, /indicative/i);
  }
  assert.ok((await oandaFxPracticeAdapter.catalog.list()).every((row) => row.fx?.feed.status === "needs_connection"),
    "wrapping does not mutate the shared stub rows");
});

// ── mock OANDA practice server ────────────────────────────────────────────────

interface MockOanda {
  origin: string;
  requests: { url: string; authorization: string | undefined }[];
  streams: http.ServerResponse[];
  mode: "ok" | "unauthorized";
  close(): Promise<void>;
}

async function mockOanda(): Promise<MockOanda> {
  const state: MockOanda = { origin: "", requests: [], streams: [], mode: "ok", close: async () => {} };
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (state.mode === "unauthorized" || req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ errorMessage: "Insufficient authorization to perform request." }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://mock");
    if (url.pathname === "/v3/instruments/EUR_USD/candles") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(CANDLES));
      return;
    }
    if (url.pathname === `/v3/accounts/${ACCOUNT}/pricing/stream`) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      state.streams.push(res);
      res.write(`${PRICE_LINE.replace("2026-12-14T15:02:17.960449532Z", new Date().toISOString())}\n`);
      return;
    }
    if (url.pathname === `/v3/accounts/${ACCOUNT}/pricing`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ prices: [JSON.parse(PRICE_LINE)] }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise<void>((resolve) => {
    for (const stream of state.streams) stream.destroy();
    server.closeAllConnections(); server.close(() => resolve());
  });
  return state;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("mock server: REST candles use explicit granularity/price/count and a Bearer token", async () => {
  const server = await mockOanda();
  try {
    const client = createOandaV20Http({ token: TOKEN, accountId: ACCOUNT, restOrigin: server.origin });
    const bars = await client.candles("EUR_USD", "1m", Date.UTC(2026, 11, 14, 15, 0), Date.UTC(2026, 11, 14, 15, 2));
    assert.equal(bars.length, 3, "the forming last candle is kept as the live bar");
    const url = new URL(server.requests[0]!.url, "http://mock");
    assert.equal(url.searchParams.get("granularity"), "M1");
    assert.equal(url.searchParams.get("price"), "M");
    assert.ok(Number(url.searchParams.get("count")) <= 5000);
    assert.equal(server.requests[0]!.authorization, `Bearer ${TOKEN}`);
    const adapter = configuredOandaPracticeAdapter(oandaFxPracticeAdapter, client);
    assert.equal(adapter.candles.availability.support, "supported");
    const ticker = await adapter.ticker.fetch(["EUR_USD"]);
    assert.equal(ticker[0]!.values.mid, (1.09725 + 1.09735) / 2);
    assert.equal(ticker[0]!.canonicalInstrumentId, "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash");
  } finally { await server.close(); }
});

test("mock server: the pricing stream drives live mid bars and quotes; heartbeats keep it alive", async () => {
  const server = await mockOanda();
  const relay = new LiveRelay({ providerId: "oanda-v20-fx-practice", feed: "OANDA practice", maxSymbols: 20,
    upstream: createOandaPricingUpstream({ token: TOKEN, accountId: ACCOUNT, streamOrigin: server.origin }),
    fetchMinutes: async () => [], // Real wall-clock time may be a weekend; only the provider's tradeable flag is under test here.
    session: (_s, _now, ctx) => ({ open: ctx.tradeable !== false }),
    flushDelayMs: 0, staleAfterMs: 300, watchdogMs: 20, backoff: { baseMs: 20, maxMs: 40 } });
  const chart = new ChartModel();
  try {
    assert.ok(relay.subscribe("EUR_USD", "1m", chart.apply).ok);
    await waitFor(() => chart.events.some((e) => e.type === "bar"), "first mid bar");
    const bar = chart.events.find((e): e is Extract<LiveEvent, { type: "bar" }> => e.type === "bar")!.bar;
    assert.equal(bar.close, (1.09725 + 1.09735) / 2);
    assert.ok(chart.events.some((e) => e.type === "quote" && e.quote.bid === 1.09725 && e.quote.ask === 1.09735));
    assert.equal(chart.lastStatus, "live:streaming");
    // Heartbeats for longer than the stale window keep it live.
    for (let i = 0; i < 6; i += 1) {
      server.streams[0]!.write(`${HEARTBEAT_LINE}\n`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(chart.lastStatus, "live:streaming");
    assert.equal(server.streams.length, 1, "no reconnect while heartbeats arrive");
    // Weekend / closed: OANDA marks the price not tradeable.
    server.streams[0]!.write(`${PRICE_LINE.replace("\"tradeable\":true", "\"tradeable\":false")
      .replace("2026-12-14T15:02:17.960449532Z", new Date().toISOString())}\n`);
    await waitFor(() => chart.lastStatus === "market_closed:session_closed", "market closed");
    // Silence past the stale window: reconnecting, then a new stream.
    await waitFor(() => chart.statuses.includes("reconnecting:stale"), "stale");
    await waitFor(() => server.streams.length >= 2, "reopened stream");
    const streamUrl = new URL(server.requests.find((r) => r.url.includes("/pricing/stream"))!.url, "http://mock");
    assert.equal(streamUrl.searchParams.get("instruments"), "EUR_USD");
    assert.ok(!JSON.stringify(chart.events).includes(TOKEN), "the token never reaches a viewer");
  } finally { relay.close(); await server.close(); }
});

test("mock server: a rejected token is 'unavailable' with the reason", async () => {
  const server = await mockOanda();
  server.mode = "unauthorized";
  const relay = new LiveRelay({ providerId: "oanda-v20-fx-practice", feed: "OANDA practice", maxSymbols: 20,
    upstream: createOandaPricingUpstream({ token: TOKEN, accountId: ACCOUNT, streamOrigin: server.origin }),
    fetchMinutes: async () => [], session: () => ({ open: true }), flushDelayMs: 0, fatalRetryMs: 60_000 });
  const chart = new ChartModel();
  try {
    relay.subscribe("EUR_USD", "1m", chart.apply);
    await waitFor(() => chart.lastStatus === "unavailable:auth_failed", "auth failure");
    const status = chart.events.filter((e): e is Extract<LiveEvent, { type: "status" }> => e.type === "status").at(-1)!;
    assert.match(status.status.reason, /OANDA rejected the practice token \(HTTP 401\)/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(server.requests.length, 1, "no retry storm");
  } finally { relay.close(); await server.close(); }
});

test("F6: changing several FX symbols opens one replacement and identifies the planned change", async () => {
  const server = await mockOanda();
  const ready: Array<string | undefined> = [];
  const upstream = createOandaPricingUpstream({ token: TOKEN, accountId: ACCOUNT, streamOrigin: server.origin });
  const connection = upstream.open(["EUR_USD"], {
    onReady: (reason) => ready.push(reason),
    onTick() {}, onAlive() {}, onFailure() {}, onClose() {},
  });
  try {
    await waitFor(() => ready.length === 1, "initial stream ready");
    connection.setSymbols(["EUR_USD", "GBP_USD"]);
    connection.setSymbols(["EUR_USD", "GBP_USD", "USD_JPY"]);
    connection.setSymbols(["GBP_USD", "USD_JPY"]);
    await waitFor(() => ready.length === 2, "replacement stream ready");
    assert.deepEqual(ready, [undefined, "subscription_change"]);
    assert.equal(server.streams.length, 2);
    const url = new URL(server.requests[1]!.url, "http://mock");
    assert.equal(url.searchParams.get("instruments"), "GBP_USD,USD_JPY");
  } finally { connection.close(); await server.close(); }
});

test("read URLs are built only for candles, pricing and the pricing stream", () => {
  assert.equal(oandaReadUrl({ kind: "candles", instrument: "EUR_USD", granularity: "M1", price: "M", from: 0, count: 5000 }).pathname,
    "/v3/instruments/EUR_USD/candles");
  assert.throws(() => oandaReadUrl({ kind: "candles", instrument: "EUR_USD", granularity: "M1", price: "M", from: 0, count: 5001 }));
  assert.throws(() => oandaReadUrl({ kind: "candles", instrument: "../orders", granularity: "M1", price: "M", from: 0, count: 1 }));
  assert.throws(() => oandaReadUrl({ kind: "pricing", accountId: "101-004-1/orders", instruments: ["EUR_USD"] }));
  assert.equal(oandaReadUrl({ kind: "pricing_stream", accountId: ACCOUNT, instruments: ["EUR_USD"] }).host,
    "stream-fxpractice.oanda.com");
});

test("F5: the FX day bucket in the first hour of the Monday after spring-forward is Sunday 17:00 New York", () => {
  // Mon 2026-03-09 00:30 EDT (04:30Z): the 23-hour Sunday 8 March made `now - 24 h` land on Saturday.
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 2, 9, 4, 30)), Date.UTC(2026, 2, 8, 21));
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 2, 9, 5, 30)), Date.UTC(2026, 2, 8, 21));
  // Fall back: Mon 2026-11-02 00:30 EST (05:30Z) → Sun 1 Nov 17:00 EST (22:00Z).
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 10, 2, 5, 30)), Date.UTC(2026, 10, 1, 22));
  // Month boundary: Wed 2026-04-01 03:00 EDT → Tue 31 March 17:00 EDT.
  assert.equal(fxDayBucketOpen(Date.UTC(2026, 3, 1, 7)), Date.UTC(2026, 2, 31, 21));
});

test("DATA-07: an unaligned start still reads every page (OANDA begins with the bar containing `from`)", async () => {
  // Fake OANDA: candles exist every 15 min from T0 to END; a request answers with up to `count`
  // candles starting at the bar that CONTAINS `from` (floor to 15 min), as OANDA does.
  const STEP = 900_000, T0 = Date.UTC(2026, 8, 1), END = T0 + 7_200 * STEP; // 7,201 bars, needs 2 pages of 5,000
  const requests: number[] = [];
  const fetchImpl = (async (url: URL) => {
    const from = Date.parse(url.searchParams.get("from")!), count = Number(url.searchParams.get("count"));
    requests.push(count);
    const first = Math.floor(from / STEP) * STEP;
    const candles = [];
    for (let t = first; t <= END && candles.length < count; t += STEP) {
      candles.push({ time: new Date(t).toISOString(), volume: 1, complete: true, mid: { o: "1.1", h: "1.2", l: "1.0", c: "1.15" } });
    }
    return new Response(JSON.stringify({ candles }), { status: 200 });
  }) as unknown as typeof fetch;
  const http = createOandaV20Http({ token: "t", accountId: "101-000-0000000-001", fetchImpl, restOrigin: "http://oanda.test" });
  const start = T0 + 7 * 60_000; // unaligned, like a chart's "now − N bars"
  const bars = await http.candles("EUR_USD", "15m", start, END);
  // Expected by hand: bars T0+STEP … END = 7,200 bars (the T0 bar opens before `start`), across ≥2 requests.
  assert.equal(bars.length, 7_200);
  assert.equal(bars[0]!.openTime, T0 + STEP);
  assert.equal(bars.at(-1)!.openTime, END);
  assert.ok(requests.length >= 2, `pages requested: ${requests.length}`);
});
