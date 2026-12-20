import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { scannerRoutes } from "../src/api/routes/scanner";
import {
  scannerRequest, ScannerServiceError, SCANNER_TOKEN_HEADER,
} from "../src/scanner/client";
import { userMayReach } from "../src/security/requestUser";

// X-13: the Platform -> Scanner shared secret.

const TOKEN = "scanner-token-test-fixture-not-a-secret-0001";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}

function recordingFetch(status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    return jsonResponse(status === 200 ? { ok: true } : { detail: "missing or invalid scanner token" }, status);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function withToken(value: string | undefined, t: { after: (fn: () => void) => void }) {
  const previous = process.env.SCANNER_SERVICE_TOKEN;
  if (value === undefined) delete process.env.SCANNER_SERVICE_TOKEN;
  else process.env.SCANNER_SERVICE_TOKEN = value;
  t.after(() => {
    if (previous === undefined) delete process.env.SCANNER_SERVICE_TOKEN;
    else process.env.SCANNER_SERVICE_TOKEN = previous;
  });
}

test("no SCANNER_SERVICE_TOKEN: the request carries no token header (unchanged)", async (t) => {
  withToken(undefined, t);
  const { calls, fetchImpl } = recordingFetch();
  await scannerRequest({ method: "GET", path: "/api/screener" }, { baseUrl: "http://scanner:8000", fetchImpl });
  await scannerRequest({ method: "POST", path: "/api/refresh", body: {} }, { baseUrl: "http://scanner:8000", fetchImpl });
  assert.deepEqual(calls[0]?.headers, { accept: "application/json" });
  assert.deepEqual(calls[1]?.headers, { accept: "application/json", "content-type": "application/json" });
});

test("blank SCANNER_SERVICE_TOKEN counts as unset", async (t) => {
  withToken("   ", t);
  const { calls, fetchImpl } = recordingFetch();
  await scannerRequest({ method: "GET", path: "/api/health" }, { baseUrl: "http://scanner:8000", fetchImpl });
  assert.equal(SCANNER_TOKEN_HEADER in calls[0]!.headers, false);
});

test("SCANNER_SERVICE_TOKEN set: every request sends it (trimmed) in X-Scanner-Token", async (t) => {
  withToken(`  ${TOKEN}\n`, t);
  const { calls, fetchImpl } = recordingFetch();
  await scannerRequest({ method: "GET", path: "/api/screener" }, { baseUrl: "http://scanner:8000", fetchImpl });
  await scannerRequest({ method: "PATCH", path: "/api/config", body: { a: 1 } }, { baseUrl: "http://scanner:8000", fetchImpl });
  assert.equal(SCANNER_TOKEN_HEADER, "x-scanner-token");
  assert.deepEqual(calls[0]?.headers, { accept: "application/json", "x-scanner-token": TOKEN });
  assert.deepEqual(calls[1]?.headers, {
    accept: "application/json", "content-type": "application/json", "x-scanner-token": TOKEN,
  });
});

test("Scanner refusing the Platform maps to 502, never a browser-facing 401/403", async () => {
  for (const status of [401, 403]) {
    const { fetchImpl } = recordingFetch(status);
    await assert.rejects(
      scannerRequest({ method: "GET", path: "/api/screener" }, { baseUrl: "http://scanner:8000", fetchImpl, token: "wrong" }),
      (error: unknown) => error instanceof ScannerServiceError && error.status === 502 &&
        error.message === "Scanner service refused the Platform's credentials" &&
        !error.message.includes("wrong"),
    );
  }
});

test("Platform scanner routes forward the token and turn a token refusal into 502", async (t) => {
  withToken(TOKEN, t);
  const app = Fastify({ logger: false });
  await app.register(scannerRoutes);
  t.after(() => app.close());
  const originalFetch = globalThis.fetch;
  const seen: Array<string | undefined> = [];
  let refuse = false;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push((init?.headers as Record<string, string>)[SCANNER_TOKEN_HEADER]);
    return refuse ? jsonResponse({ detail: "missing or invalid scanner token" }, 401) : jsonResponse({ ok: true });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const ok = await app.inject({ method: "GET", url: "/api/scanner/health" });
  assert.equal(ok.statusCode, 200);
  refuse = true;
  const refused = await app.inject({ method: "GET", url: "/api/scanner" });
  assert.equal(refused.statusCode, 502);
  assert.equal(refused.json().error, "Scanner service refused the Platform's credentials");
  assert.equal(refused.body.includes(TOKEN), false);
  assert.deepEqual(seen, [TOKEN, TOKEN]);
});

/**
 * The scanner route table and what a standard account may reach. Pinned
 * exactly, so any added/removed route or allowlist change fails here.
 */
const SCANNER_ROUTES: ReadonlyArray<[string, string, string, boolean]> = [
  // method, registered route, concrete path, standard user may reach
  ["GET", "/api/scanner", "/api/scanner", true],
  ["GET", "/api/scanner/health", "/api/scanner/health", true],
  ["GET", "/api/scanner/presets", "/api/scanner/presets", true],
  ["GET", "/api/scanner/patterns/catalog", "/api/scanner/patterns/catalog", true],
  ["POST", "/api/scanner/patterns/analyze", "/api/scanner/patterns/analyze", true],
  ["GET", "/api/scanner/classical-patterns/catalog", "/api/scanner/classical-patterns/catalog", true],
  ["POST", "/api/scanner/classical-patterns/analyze", "/api/scanner/classical-patterns/analyze", true],
  ["PATCH", "/api/scanner/config", "/api/scanner/config", false],
  ["POST", "/api/scanner/refresh", "/api/scanner/refresh", false],
  ["POST", "/api/scanner/symbols", "/api/scanner/symbols", false],
  ["DELETE", "/api/scanner/symbols/:base/:quote", "/api/scanner/symbols/BTC/USDT", false],
  ["GET", "/api/scanner/calibration/:base/:quote", "/api/scanner/calibration/BTC/USDT", true],
  ["POST", "/api/scanner/calibrate/:base/:quote", "/api/scanner/calibrate/BTC/USDT", false],
  ["POST", "/api/scanner/presets", "/api/scanner/presets", false],
  ["POST", "/api/scanner/presets/:name/load", "/api/scanner/presets/x/load", false],
  ["DELETE", "/api/scanner/presets/:name", "/api/scanner/presets/x", false],
  // R20-02: the account's OWN list and view (screenerPreferencesDb.test.ts proves the ownership).
  ["GET", "/api/scanner/preferences", "/api/scanner/preferences", true],
  ["PUT", "/api/scanner/preferences", "/api/scanner/preferences", true],
  ["GET", "/api/scanner/mine", "/api/scanner/mine", true],
];

test("scanner routes are unchanged and standard users reach only the read/analyze ones", async (t) => {
  const app = Fastify({ logger: false });
  const registered: string[] = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) {
      if (method !== "HEAD") registered.push(`${method} ${route.url}`);
    }
  });
  await app.register(scannerRoutes);
  await app.ready();
  t.after(() => app.close());

  assert.deepEqual(registered.sort(), SCANNER_ROUTES.map(([m, r]) => `${m} ${r}`).sort());
  for (const [method, , path, allowed] of SCANNER_ROUTES) {
    assert.equal(userMayReach(method, path), allowed, `${method} ${path}`);
  }
});

test("R22: an unreachable screener keeps its public 503 sentence and carries only the transport cause for the log", async () => {
  const socket = Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET", message: "other side closed" } });
  const fetchImpl = (async () => { throw socket; }) as unknown as typeof fetch;
  await assert.rejects(
    scannerRequest({ method: "POST", path: "/api/screener/rows", body: {} }, { baseUrl: "http://scanner:8000", fetchImpl }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 503
      && error.message === "Scanner service is unavailable" && error.reachFailure === "TypeError:UND_ERR_SOCKET");
});

test("R23 G1: a read or pure computation reset before any answer is sent once more on a fresh connection; a write never", async () => {
  const reset = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const calls: string[] = [];
  const flaky = (fails: number) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`);
    if (fails-- > 0) throw reset();
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const base = { baseUrl: "http://scanner:8000" };
  assert.deepEqual(await scannerRequest({ method: "POST", path: "/api/screener/rows", body: {} }, { ...base, fetchImpl: flaky(1) }), { ok: true });
  assert.deepEqual(await scannerRequest({ method: "GET", path: "/api/screener" }, { ...base, fetchImpl: flaky(1) }), { ok: true });
  assert.equal(calls.length, 4, "each was sent exactly twice");
  calls.length = 0;
  await assert.rejects(scannerRequest({ method: "POST", path: "/api/screener/rows", body: {} }, { ...base, fetchImpl: flaky(2) }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 503 && error.reachFailure === "TypeError:ECONNRESET");
  assert.equal(calls.length, 2, "only one retry");
  calls.length = 0;
  await assert.rejects(scannerRequest({ method: "PATCH", path: "/api/config", body: {} }, { ...base, fetchImpl: flaky(1) }),
    (error: unknown) => error instanceof ScannerServiceError && error.status === 503);
  assert.equal(calls.length, 1, "a write is never resent");
  calls.length = 0;
  const timeoutLike = (async () => { calls.push("x"); throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); }) as unknown as typeof fetch;
  await assert.rejects(scannerRequest({ method: "GET", path: "/api/screener" }, { ...base, fetchImpl: timeoutLike }));
  assert.equal(calls.length, 1, "a timeout is never retried");
});
