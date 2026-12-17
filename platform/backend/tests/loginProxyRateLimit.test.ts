/**
 * X-05 (AUTHX-01): sign-in rate limiting behind a reverse proxy, reproduced
 * with Fastify inject — every request arrives from the proxy's address
 * (10.0.0.1) carrying the real client in X-Forwarded-For, as Caddy sends it.
 * Wrong passwords for the admin NAME are used so no database is needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { config } from "../src/config";
import { buildServer } from "../src/api/server";
import { registerHealthRoutes } from "../src/api/routes/health";
import { hashPassword } from "../src/security/session";
import {
  accountLoginKey, accountLoginLimiter, loginLimiter, proxyWarnings, resetProxyWarningForTests,
} from "../src/security/rateLimit";
import type { LiveRunner } from "../src/engine/liveRunner";

const PROXY = "10.0.0.1";

async function withServer(trustProxy: boolean, t: { after: (fn: () => unknown) => void }) {
  const previous = {
    authEnabled: config.authEnabled, trustProxy: config.trustProxy, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, sessionSecret: config.sessionSecret,
  };
  Object.assign(config, {
    authEnabled: true, trustProxy, adminUsername: "owner", adminPasswordHash: hashPassword("the right one"),
    sessionSecret: "login-proxy-test-secret-000000000000000000",
  });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());
  const attempt = (client: string, username: string, password = "wrong guess") => app.inject({
    method: "POST", url: "/api/auth/login", remoteAddress: PROXY,
    headers: { "x-forwarded-for": client }, payload: { username, password },
  });
  return { app, attempt };
}

const reset = (...keys: string[]) => { for (const k of keys) { loginLimiter.reset(k); accountLoginLimiter.reset(accountLoginKey(k)); } };

test("X-05 reproduced: without TRUST_PROXY, every client behind the proxy shares ONE sign-in bucket", async (t) => {
  reset(PROXY, "alice-name", "bob-name");
  resetProxyWarningForTests();
  const { attempt } = await withServer(false, t);
  for (let i = 0; i < 5; i++) assert.equal((await attempt("203.0.113.1", "alice-name")).statusCode, 401);
  // A different person, another address, another account: refused by alice's typos.
  const bob = await attempt("198.51.100.2", "bob-name");
  assert.equal(bob.statusCode, 429, "one shared bucket: the proxy's address");
  assert.deepEqual(proxyWarnings(), ["forwarded_headers_without_trust_proxy"], "the misconfiguration is reported");
});

test("X-05: with TRUST_PROXY, each client behind the proxy has its own bucket and no warning is raised", async (t) => {
  reset("203.0.113.1", "198.51.100.2", "alice-name", "bob-name");
  resetProxyWarningForTests();
  const { attempt } = await withServer(true, t);
  for (let i = 0; i < 5; i++) assert.equal((await attempt("203.0.113.1", "alice-name")).statusCode, 401);
  assert.equal((await attempt("203.0.113.1", "alice-name")).statusCode, 429, "alice's address is limited");
  assert.equal((await attempt("198.51.100.2", "bob-name")).statusCode, 401, "bob is not");
  assert.deepEqual(proxyWarnings(), []);
});

test("X-05: wrong passwords are limited per account whatever address they claim, a correct one included", async (t) => {
  reset("owner");
  const { attempt } = await withServer(true, t);
  // Rotating forged X-Forwarded-For values: a fresh address bucket every time.
  for (let i = 0; i < 10; i++) {
    const res = await attempt(`192.0.2.${i + 10}`, i % 2 ? "OWNER" : " owner ");
    assert.equal(res.statusCode, 401, `attempt ${i + 1}`);
  }
  const locked = await attempt("192.0.2.200", "owner", "the right one");
  assert.equal(locked.statusCode, 429, "the account's bucket is full: even the right password waits");
  assert.ok(Number(locked.headers["retry-after"]) > 0);
  // Another account is unaffected.
  reset("someone-else");
  assert.equal((await attempt("192.0.2.201", "someone-else")).statusCode, 401);
  reset("owner", "someone-else");
});

test("X-05: /readyz carries the proxy warning without becoming unready", async (t) => {
  resetProxyWarningForTests();
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await registerHealthRoutes(app, {
    query: async (sql: string) => ({ rows: sql.includes("schema_migrations") ? [{ filename: "001.sql" }] : [] }),
    requiredMigrations: () => ["001.sql"],
  } as never);
  assert.equal((await app.inject({ method: "GET", url: "/readyz" })).json().warnings, undefined);
  const { noteForwardedHeaders } = await import("../src/security/rateLimit");
  const logged: string[] = [];
  const log = { warn: (_o: object, msg: string) => { logged.push(msg); } };
  noteForwardedHeaders({ "x-forwarded-for": "203.0.113.1" }, true, log);
  assert.equal(logged.length, 0, "trusted: nothing to say");
  noteForwardedHeaders({}, false, log);
  assert.equal(logged.length, 0, "no forwarded header: nothing to say");
  noteForwardedHeaders({ "x-forwarded-for": "203.0.113.1" }, false, log);
  noteForwardedHeaders({ "x-forwarded-for": "203.0.113.2" }, false, log);
  assert.equal(logged.length, 1, "logged once per process");
  const ready = await app.inject({ method: "GET", url: "/readyz" });
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json().warnings, ["forwarded_headers_without_trust_proxy"]);
  resetProxyWarningForTests();
});
