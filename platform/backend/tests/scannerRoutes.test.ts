import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { config } from "../src/config";
import { buildServer } from "../src/api/server";
import {
  scannerRoutes, scannerConfigPatch, patternAnalysisRequest,
} from "../src/api/routes/scanner";
import { scannerRequest, ScannerServiceError } from "../src/scanner/client";
import { SESSION_COOKIE, signSession } from "../src/security/session";
import type { LiveRunner } from "../src/engine/liveRunner";
import { useUserLoaderForTests } from "../src/security/requestUser";
import { ADMIN_USER_ID } from "../src/repositories/users";

const MARKET = {
  exchange: "binance", market_type: "spot", contract_type: null,
  linear: false, spot: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}

test("Scanner client preserves canonical Spot identity and sends no browser credentials", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ market: MARKET, rows: [] });
  }) as typeof fetch;
  const result = await scannerRequest<{ market: typeof MARKET }>({ method: "GET", path: "/api/screener" }, {
    baseUrl: "http://scanner.internal:8000", fetchImpl,
  });
  assert.deepEqual(result.market, MARKET);
  assert.equal(calls[0]?.url, "http://scanner.internal:8000/api/screener");
  assert.deepEqual(calls[0]?.init?.headers, { accept: "application/json" });
  assert.equal(JSON.stringify(calls).toLowerCase().includes("authorization"), false);
  assert.equal(result.market.spot, true);
});

test("Scanner boundary forwards only approved timeframe writes and validation details", async (t) => {
  const app = Fastify({ logger: false });
  await app.register(scannerRoutes);
  t.after(() => app.close());
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body?.toString() });
    if (String(url).endsWith("/api/config")) return jsonResponse({ detail: "bad timeframe" }, 422);
    return jsonResponse({ ok: true, market: MARKET });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const refresh = await app.inject({ method: "POST", url: "/api/scanner/refresh?force=true" });
  assert.equal(refresh.statusCode, 200);
  assert.equal(calls[0]?.url, "http://127.0.0.1:8000/api/refresh?force=true");

  const patch = await app.inject({ method: "PATCH", url: "/api/scanner/config",
    payload: { indicators: { rsi: { timeframe: "15m" } } } });
  assert.equal(patch.statusCode, 422);
  assert.equal(patch.json().error, "bad timeframe");
  assert.equal(calls[1]?.body, JSON.stringify({ indicators: { rsi: { timeframe: "15m" } } }));

  const strategyMutation = await app.inject({ method: "PATCH", url: "/api/scanner/config",
    payload: { strategy: { rsi_level: 55 } } });
  assert.equal(strategyMutation.statusCode, 400);
  assert.match(strategyMutation.json().error, /unsupported field/);
  assert.throws(() => scannerConfigPatch({ scoring: { weights: { trend: 99 } } }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 400);

  const arbitrary = await app.inject({ method: "GET", url: "/api/scanner/proxy/api/config" });
  assert.equal(arbitrary.statusCode, 404);
  assert.equal(calls.length, 2);
});

test("Scanner unavailable maps to a bounded 503 without exposing an internal URL", async () => {
  await assert.rejects(
    scannerRequest({ method: "GET", path: "/api/screener" }, { baseUrl: "" }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 503 &&
      error.message === "Scanner service is not configured",
  );
  await assert.rejects(
    scannerRequest({ method: "GET", path: "/api/screener" }, {
      baseUrl: "http://secret-scanner.internal:8000",
      fetchImpl: (async () => { throw new Error("connect ECONNREFUSED secret-scanner.internal"); }) as typeof fetch,
      timeoutMs: 10,
    }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 503 &&
      error.message === "Scanner service is unavailable" && !error.message.includes("internal"),
  );
});

test("pattern analysis boundary is explicit, compatible market types only, and bounded", async (t) => {
  const body = {
    venue: "BINANCE", market_type: "spot", symbol: "BTCUSDT", timeframe: "45m",
    as_of: 4_500_000,
    candles: [{
      open_time: 900_000, open: 100, high: 105, low: 98, close: 103,
      close_time: 3_599_999,
    }],
  };
  assert.deepEqual(patternAnalysisRequest(body), body);
  // DATA-06: reachable Spot venues carry their own provenance through unchanged.
  for (const venue of ["COINBASE", "KRAKEN", "BINANCE_US"]) {
    const other = { ...body, venue, symbol: "BTCUSD" };
    assert.deepEqual(patternAnalysisRequest(other), other);
  }
  // R20-01: every compatible market type on any canonical venue (session markets included).
  for (const other of [
    { ...body, venue: "BYBIT" },
    { ...body, venue: "OKX", market_type: "spot" },
    { ...body, venue: "GATEIO", market_type: "perpetual" },
    { ...body, venue: "OANDA", market_type: "fx_pair", symbol: "EURUSD" },
    { ...body, venue: "OANDA", market_type: "commodity", symbol: "XAUUSD" },
    { ...body, venue: "NASDAQ", market_type: "stock", symbol: "AAPL" },
    { ...body, venue: "NYSE", market_type: "stock", symbol: "BRK.B" },
    { ...body, venue: "ARCA", market_type: "etf", symbol: "SPY" },
    // Review: any canonical token (underscore, up to 32 characters) the chart can carry.
    { ...body, venue: "NYSE", market_type: "stock", symbol: "FOO_A" },
    { ...body, venue: "OANDA", market_type: "fx_pair", symbol: `${"A".repeat(32)}${"B".repeat(32)}` },
  ]) {
    assert.deepEqual(patternAnalysisRequest(other), other);
  }
  for (const invalid of [
    { ...body, venue: "coinbase" },
    { ...body, venue: "" },
    { ...body, market_type: "future" },
    { ...body, market_type: "index" },
    { ...body, market_type: "continuous_future" },
    { ...body, symbol: "BTC/USDT" },
    { ...body, timeframe: "1w" },
    { ...body, candles: [] },
    { ...body, extra: true },
  ]) {
    assert.throws(() => patternAnalysisRequest(invalid), ScannerServiceError);
  }

  const app = Fastify({ logger: false });
  await app.register(scannerRoutes);
  t.after(() => app.close());
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body?: string }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body?.toString() });
    return jsonResponse({ detector_version: "2.0.0", patterns: [] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const response = await app.inject({
    method: "POST", url: "/api/scanner/patterns/analyze", payload: body,
  });
  assert.equal(response.statusCode, 200);
  assert.equal(calls[0]?.url, "http://127.0.0.1:8000/api/patterns/analyze");
  assert.deepEqual(JSON.parse(calls[0]!.body!), body);

  const classical = await app.inject({
    method: "POST", url: "/api/scanner/classical-patterns/analyze", payload: body,
  });
  assert.equal(classical.statusCode, 200);
  assert.equal(calls[1]?.url, "http://127.0.0.1:8000/api/classical-patterns/analyze");
  assert.deepEqual(JSON.parse(calls[1]!.body!), body);
});

test("Platform session gate protects Scanner reads and permits a signed owner session", async (t) => {
  const previous = {
    authEnabled: config.authEnabled, adminUsername: config.adminUsername,
    sessionSecret: config.sessionSecret,
  };
  config.authEnabled = true;
  config.adminUsername = "owner";
  config.sessionSecret = "scanner-route-test-session-secret-000000000000";
  t.after(() => Object.assign(config, previous));
  // The legacy owner cookie is the admin account; no database in this test.
  useUserLoaderForTests(async (id) => (id === ADMIN_USER_ID
    ? { id, role: "admin", sessionVersion: 1 } : null));
  t.after(() => useUserLoaderForTests(null));

  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return jsonResponse({ market: MARKET, rows: [] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());
  const denied = await app.inject({ method: "GET", url: "/api/scanner" });
  assert.equal(denied.statusCode, 401);
  assert.equal(fetches, 0);

  const token = signSession("owner", config.sessionSecret);
  const allowed = await app.inject({ method: "GET", url: "/api/scanner",
    headers: { cookie: `${SESSION_COOKIE}=${token}` } });
  assert.equal(allowed.statusCode, 200);
  assert.deepEqual(allowed.json().market, MARKET);
  assert.equal(fetches, 1);
  assert.match(String(allowed.headers["set-cookie"]), new RegExp(`^${SESSION_COOKIE}=`));
});
