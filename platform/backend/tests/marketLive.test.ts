/**
 * LIVE-01: the SSE route and the stream descriptor. Loopback only; the Alpaca
 * side is the mock websocket server, the history side a fixture adapter.
 */
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { marketLiveRoutesFor, liveStreamDescriptor, ALPACA_NEEDS_CONNECTION, type LiveProviderBinding } from "../src/api/routes/marketLive";
import { marketCatalogRoutesFor } from "../src/api/routes/marketCatalog";
import { createAlpacaUsEquityAdapter, ALPACA_EQUITY_VENUES } from "../src/market/alpacaEquitiesAdapter";
import { createAlpacaIexUpstream } from "../src/market/alpacaStream";
import { LiveRelay } from "../src/market/liveRelay";
import { ProviderRegistry } from "../src/market/registry";
import type { Candle } from "../src/types/market";
import { KEY, mockAlpaca, SECRET } from "./support/mockAlpaca";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

function registryWithAapl(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter({
    list: async () => [{ symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock",
      classificationSource: "fixture", status: "active", tradable: true, fractionable: true }],
    bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [],
  }));
  return registry;
}

function minute(time: number, close: number): Candle {
  return { symbol: "AAPL", interval: "1m", openTime: time, closeTime: time + 59_999, open: close, high: close,
    low: close, close, volume: 1 };
}

async function serve(bindings: LiveProviderBinding[], registry: ProviderRegistry,
  options: { maxStreamsPerUser?: number; maxStreamsTotal?: number; maxStreamOpensPerUser?: number } = {}) {
  const app = Fastify();
  app.decorateRequest("user", null);
  // Stand-in for the session gate: a request is signed in only with this header.
  app.addHook("onRequest", async (req) => {
    const member = req.headers["x-test-session"];
    if (member === "member" || member === "other-member") {
      (req as unknown as { user: unknown }).user = { id: member, role: "user", sessionVersion: 1 };
    }
  });
  await app.register(marketLiveRoutesFor({ registry, bindings: () => bindings, authEnabled: true, heartbeatMs: 50, ...options }));
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, port: (app.server.address() as AddressInfo).port };
}

function readSse(port: number, path: string, headers: Record<string, string>, until: (body: string) => boolean,
  timeoutMs = 3_000): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path, headers }, (response) => {
      let body = "";
      const timer = setTimeout(() => { request.destroy(); reject(new Error(`SSE timeout; got: ${body}`)); }, timeoutMs);
      const finish = () => { clearTimeout(timer); request.destroy(); resolve({ status: response.statusCode ?? 0, headers: response.headers, body }); };
      response.on("data", (chunk) => { body += chunk.toString(); if (until(body)) finish(); });
      response.on("end", finish);
    });
    request.on("error", (error) => { if (!request.destroyed) reject(error); });
  });
}

test("the live route requires a signed-in session", async () => {
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30,
    upstream: { open: () => ({ setSymbols: () => {}, close: () => {} }) }, fetchMinutes: async () => [],
    session: () => ({ open: true }) });
  const binding: LiveProviderBinding = { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES,
    instrumentTypes: ["stock", "etf"], feed: "IEX", relay, missingReason: ALPACA_NEEDS_CONNECTION };
  const { app, port } = await serve([binding], registryWithAapl());
  try {
    const anonymous = await readSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`, {}, () => false);
    assert.equal(anonymous.status, 401);
    assert.equal(relay.stats().symbols.length, 0, "an anonymous request subscribes nothing");
    const bad = await readSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=7m`,
      { "x-test-session": "member" }, () => false);
    assert.equal(bad.status, 400);
  } finally { relay.close(); await app.close(); }
});

test("SSE: join snapshot, status and live bars stream from the relay; no credential is ever emitted", async () => {
  const server = await mockAlpaca();
  const now = Date.now();
  const lastMinute = Math.floor(now / 60_000) * 60_000 - 60_000;
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX exchange only — not the whole US market",
    maxSymbols: 30, upstream: createAlpacaIexUpstream({ key: KEY, secret: SECRET, url: server.url }),
    fetchMinutes: async () => [minute(lastMinute, 190)], session: () => ({ open: true }), flushDelayMs: 0 });
  const binding: LiveProviderBinding = { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES,
    instrumentTypes: ["stock", "etf"], feed: relay.feed, relay, missingReason: ALPACA_NEEDS_CONNECTION };
  const { app, port } = await serve([binding], registryWithAapl());
  try {
    const sent = setInterval(() => {
      for (const socket of server.sockets) {
        socket.send(JSON.stringify([{ T: "t", S: "AAPL", i: 1, x: "V", p: 191.25, s: 3, t: new Date().toISOString(), c: ["@"], z: "C" }]));
      }
    }, 20);
    const response = await readSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m&since=${lastMinute}`,
      { "x-test-session": "member" }, (body) => body.includes("event: bar\n") && body.includes("\"state\":\"live\"")
        && body.includes(": keep-alive"));
    clearInterval(sent);
    assert.equal(response.status, 200);
    assert.match(String(response.headers["content-type"]), /^text\/event-stream/);
    assert.match(String(response.headers["cache-control"]), /no-transform/);
    assert.match(response.body, /event: bars\nid: \d+\ndata: \{"interval":"1m","bars":\[\{"time":\d+,"open":190/);
    assert.match(response.body, /event: bar\nid: \d+\ndata: .*"close":191.25/);
    assert.match(response.body, /event: quote\ndata: .*"last":191.25/);
    assert.match(response.body, /"feed":"IEX exchange only — not the whole US market"/);
    assert.ok(!response.body.includes(KEY) && !response.body.includes(SECRET), "credentials never leave the server");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(relay.stats().listeners, 0, "a closed browser connection unsubscribes");
    assert.equal(relay.stats().phase, "idle", "and the last one closes the upstream");
  } finally { relay.close(); await app.close(); await server.close(); }
});

test("SSE: a refused 31st symbol is said as an unavailable status, not a silent failure", async () => {
  const relay = new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 0,
    symbolLimitReason: "Alpaca's free plan streams at most 30 symbols at once; close a stock chart to free one.",
    upstream: { open: () => ({ setSymbols: () => {}, close: () => {} }) }, fetchMinutes: async () => [],
    session: () => ({ open: true }) });
  const binding: LiveProviderBinding = { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES,
    instrumentTypes: ["stock", "etf"], feed: "IEX", relay, missingReason: ALPACA_NEEDS_CONNECTION };
  const { app, port } = await serve([binding], registryWithAapl());
  try {
    const response = await readSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`,
      { "x-test-session": "member" }, () => false);
    assert.equal(response.status, 200);
    assert.match(response.body, /retry: 60000/);
    assert.match(response.body, /"state":"unavailable","reasonCode":"symbol_limit"/);
  } finally { relay.close(); await app.close(); }
});

test("without keys: 'Needs your connection' from the descriptor, 409 from the stream, and no provider request", async () => {
  let catalogReads = 0;
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter({
    list: async () => { catalogReads += 1; throw new Error("must not be called"); },
    bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [],
  }));
  const binding: LiveProviderBinding = { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES,
    instrumentTypes: ["stock", "etf"], feed: "IEX", relay: null, missingReason: ALPACA_NEEDS_CONNECTION };
  const descriptor = await liveStreamDescriptor(AAPL, "candle", "1m", registry, [binding]);
  assert.equal(descriptor?.code, 200);
  const body = descriptor!.body as { transport: string; relay: { available: boolean; path: null; status: { state: string; reason: string } } };
  assert.equal(body.transport, "relay");
  assert.equal(body.relay.available, false);
  assert.equal(body.relay.path, null);
  assert.equal(body.relay.status.state, "needs_connection");
  assert.equal(body.relay.status.reason, "Needs your connection — add your free Alpaca account");
  assert.equal(await liveStreamDescriptor(AAPL, "ticker", "1m", registry, [binding]), null,
    "ticker streams keep the existing REST polling");
  assert.equal(await liveStreamDescriptor("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", "candle", "1m", registry, [binding]), null,
    "public crypto stays browser-direct");
  const { app, port } = await serve([binding], registry);
  try {
    const response = await readSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`,
      { "x-test-session": "member" }, () => false);
    assert.equal(response.status, 409, "a non-200 stops a browser EventSource instead of retrying forever");
    assert.match(response.body, /Needs your connection/);
  } finally { await app.close(); }
  assert.equal(catalogReads, 0);
});

test("the existing stream descriptor route answers transport=relay for a stock (process env has no keys)", async () => {
  const app = Fastify();
  await app.register(marketCatalogRoutesFor(new ProviderRegistry()));
  await app.ready();
  try {
    const relayed = await app.inject({ method: "GET",
      url: `/api/market/v1/stream/${encodeURIComponent(AAPL)}?kind=candle&interval=5m` });
    assert.equal(relayed.statusCode, 200);
    assert.equal(relayed.json().transport, "relay");
    assert.equal(relayed.json().relay.status.state, "needs_connection");
    const fx = await app.inject({ method: "GET",
      url: `/api/market/v1/stream/${encodeURIComponent("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash")}?kind=candle&interval=1m` });
    assert.equal(fx.json().relay.status.reason, "Needs your connection — add your free OANDA practice account");
    const crypto = await app.inject({ method: "GET",
      url: `/api/market/v1/stream/${encodeURIComponent("instrument:v1:UNKNOWN:spot:BTC:USD:USD:spot")}?kind=candle&interval=1m` });
    assert.equal(crypto.statusCode, 404, "non-relay instruments take the existing path unchanged");
  } finally { await app.close(); }
});

/** An SSE request held open until `close()`; `status` resolves with the response code once the first bytes arrive. */
function holdSse(port: number, path: string, headers: Record<string, string>) {
  let request!: http.ClientRequest;
  const status = new Promise<number>((resolve, reject) => {
    request = http.get({ host: "127.0.0.1", port, path, headers }, (response) => {
      if (response.statusCode !== 200) { response.resume(); resolve(response.statusCode ?? 0); return; }
      response.once("data", () => resolve(200));
    });
    request.on("error", (error) => { if (!request.destroyed) reject(error); });
  });
  return { status, close: () => request.destroy() };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function quietRelay(): LiveRelay {
  return new LiveRelay({ providerId: "alpaca-us-equities", feed: "IEX", maxSymbols: 30,
    upstream: { open: () => ({ setSymbols: () => {}, close: () => {} }) }, fetchMinutes: async () => [],
    session: () => ({ open: true }) });
}

function bindingOf(relay: LiveRelay): LiveProviderBinding {
  return { providerId: "alpaca-us-equities", venueIds: ALPACA_EQUITY_VENUES, instrumentTypes: ["stock", "etf"],
    feed: "IEX", relay, missingReason: ALPACA_NEEDS_CONNECTION };
}

test("SSE: one account's open streams are bounded, and a closed stream gives its slot back", async () => {
  const relay = quietRelay();
  const { app, port } = await serve([bindingOf(relay)], registryWithAapl(), { maxStreamsPerUser: 2 });
  const path = (interval: string) => `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=${interval}`;
  const member = { "x-test-session": "member" };
  try {
    const first = holdSse(port, path("1m"), member);
    const second = holdSse(port, path("5m"), member);
    assert.equal(await first.status, 200);
    assert.equal(await second.status, 200);
    const third = holdSse(port, path("15m"), member);
    assert.equal(await third.status, 429, "a third stream for the same account is refused");
    assert.equal(relay.stats().listeners, 2, "the refused request subscribed nothing");
    first.close();
    await wait(50);
    assert.equal(relay.stats().listeners, 1);
    const fourth = holdSse(port, path("15m"), member);
    assert.equal(await fourth.status, 200, "the closed stream's slot is free again");
    second.close(); fourth.close();
    await wait(50);
    assert.equal(relay.stats().listeners, 0);
    assert.equal(relay.stats().phase, "idle");
  } finally { relay.close(); await app.close(); }
});

test("SSE: the process-wide stream bound refuses with 503, not a silent hang", async () => {
  const relay = quietRelay();
  const { app, port } = await serve([bindingOf(relay)], registryWithAapl(), { maxStreamsTotal: 1 });
  const path = `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`;
  try {
    const held = holdSse(port, path, { "x-test-session": "member" });
    assert.equal(await held.status, 200);
    const refused = holdSse(port, path, { "x-test-session": "member" });
    assert.equal(await refused.status, 503);
    held.close();
    await wait(50);
    assert.equal(relay.stats().listeners, 0);
  } finally { relay.close(); await app.close(); }
});

test("F10: sequential stream opens use an account budget even after their slots are released", async () => {
  const relay = quietRelay();
  const { app, port } = await serve([bindingOf(relay)], registryWithAapl(), { maxStreamOpensPerUser: 2 });
  const path = `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`;
  const member = { "x-test-session": "member" };
  try {
    for (let i = 0; i < 2; i++) {
      const opened = holdSse(port, path, member);
      assert.equal(await opened.status, 200);
      opened.close();
      await wait(50);
      assert.equal(relay.stats().listeners, 0);
    }
    const refused = await readSse(port, path, member, () => false);
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers["retry-after"]) > 0);
    assert.equal(relay.stats().listeners, 0, "the gated request never reaches the relay");
    const other = holdSse(port, path, { "x-test-session": "other-member" });
    assert.equal(await other.status, 200);
    other.close();
  } finally { relay.close(); await app.close(); }
});

test("SSE: a browser that leaves while the instrument is being resolved subscribes nothing", async () => {
  const relay = quietRelay();
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter({
    list: async () => {
      await wait(150);
      return [{ symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock",
        classificationSource: "fixture", status: "active", tradable: true, fractionable: true }];
    },
    bars: async () => [], tickers: async () => [], calendar: async () => [], corporateActions: async () => [],
  }));
  const { app, port } = await serve([bindingOf(relay)], registry, { maxStreamsPerUser: 1 });
  try {
    const gone = holdSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`, { "x-test-session": "member" });
    await wait(30);
    gone.close();
    await wait(250);
    assert.equal(relay.stats().symbols.length, 0, "no orphaned subscription holds an upstream symbol");
    assert.equal(relay.stats().listeners, 0);
    const next = holdSse(port, `/api/market/v1/live/${encodeURIComponent(AAPL)}?interval=1m`, { "x-test-session": "member" });
    assert.equal(await next.status, 200, "and the account's only slot was never taken");
    next.close();
    await wait(50);
  } finally { relay.close(); await app.close(); }
});
