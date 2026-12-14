/**
 * X-19: a state-changing request another website sent is refused before any
 * route runs; the app's own requests — through the Next `/api` rewrite, in
 * development, or straight to this server — and service-to-service calls are
 * not. Through the real `buildServer`, with sign-in off so no database is
 * needed (the DB-backed session cases are in `originGuardDb.test.ts`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isCrossSiteWrite } from "../src/security/origin";
import { config } from "../src/config";
import { buildServer } from "../src/api/server";

const REFUSED = "This request came from another website and was refused.";

test("the decision: same origin, the proxied public host and PUBLIC_BASE_URL pass; other sites do not", () => {
  const w = (over: Partial<Parameters<typeof isCrossSiteWrite>[0]>) =>
    isCrossSiteWrite({ method: "POST", path: "/api/watchlists", host: "backend:4000", ...over });
  // Production: Caddy → Next rewrite → backend. Host is the backend, x-forwarded-host the public host.
  assert.equal(w({ origin: "https://trade.example.com", forwardedHost: "trade.example.com", secFetchSite: "same-origin" }), false);
  assert.equal(w({ origin: "https://trade.example.com", forwardedHost: "trade.example.com" }), false, "no Sec-Fetch-Site (older browser)");
  // Development: localhost:3000 proxied to the backend.
  assert.equal(w({ origin: "http://localhost:3000", forwardedHost: "localhost:3000", host: "localhost:4000" }), false);
  // Straight to the backend.
  assert.equal(w({ origin: "http://127.0.0.1:4000", host: "127.0.0.1:4000" }), false);
  // PUBLIC_BASE_URL is always this site.
  assert.equal(w({ origin: "https://trade.example.com", publicBaseUrl: "https://trade.example.com" }), false);
  // A sibling subdomain is SAME-SITE, which SameSite=Lax lets through: refused here.
  assert.equal(w({ origin: "https://bot.example.com", forwardedHost: "trade.example.com", secFetchSite: "same-site" }), true);
  assert.equal(w({ origin: "https://evil.test", forwardedHost: "trade.example.com", secFetchSite: "cross-site" }), true);
  assert.equal(w({ origin: "https://evil.test", forwardedHost: "trade.example.com" }), true, "Origin alone decides");
  assert.equal(w({ secFetchSite: "cross-site" }), true, "no Origin, but the browser says another site");
  assert.equal(w({ secFetchSite: "same-site" }), true);
  assert.equal(w({ origin: "null", forwardedHost: "trade.example.com" }), true, "opaque origin");
  assert.equal(w({ origin: "not a url" }), true);
  assert.equal(w({ origin: "http://trade.example.com.evil.test", forwardedHost: "trade.example.com" }), true);
  // Not a browser: nothing to forge with.
  assert.equal(w({}), false);
  // Reads change nothing.
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.equal(w({ method, origin: "https://evil.test", secFetchSite: "cross-site" }), false, method);
  }
  for (const method of ["PUT", "PATCH", "DELETE", "post"]) {
    assert.equal(w({ method, origin: "https://evil.test" }), true, method);
  }
  // HMAC service-to-service routes are exempt by path.
  assert.equal(w({ path: "/api/internal/realization-events/v1", origin: "https://bot.example.com", secFetchSite: "cross-site" }), false);
});

test("through the server: refused with 403 before the route; own-site and exempt requests reach their routes", async () => {
  const previous = { authEnabled: config.authEnabled, publicBaseUrl: config.publicBaseUrl };
  config.authEnabled = false;
  config.publicBaseUrl = "";
  const app = buildServer(() => ({} as never));
  try {
    const post = (url: string, headers: Record<string, string>) => app.inject({
      method: "POST", url, headers: { "content-type": "application/json", ...headers }, payload: "{}",
    });
    // A route that validates its body before touching the database.
    const sameSite = await post("/api/push/subscribe", {
      origin: "https://bot.example.com", "sec-fetch-site": "same-site", "x-forwarded-host": "trade.example.com",
    });
    assert.equal(sameSite.statusCode, 403);
    assert.equal(sameSite.json().error, REFUSED);
    const crossSite = await post("/api/push/subscribe", { origin: "https://evil.test", "sec-fetch-site": "cross-site" });
    assert.equal(crossSite.statusCode, 403);

    const proxied = await post("/api/push/subscribe", {
      origin: "https://trade.example.com", "sec-fetch-site": "same-origin", "x-forwarded-host": "trade.example.com",
    });
    assert.equal(proxied.statusCode, 400, "reached the route, which wants an endpoint");
    const dev = await post("/api/push/subscribe", { origin: "http://localhost:3000", "x-forwarded-host": "localhost:3000" });
    assert.equal(dev.statusCode, 400);
    const script = await post("/api/push/subscribe", {});
    assert.equal(script.statusCode, 400, "no browser headers at all");

    // The Bot's HMAC route is answered by its own signature check, never by this one.
    const internal = await post("/api/internal/realization-events/v1", {
      origin: "https://bot.example.com", "sec-fetch-site": "cross-site",
    });
    assert.notEqual(internal.json().error, REFUSED);

    // Reads are never refused.
    const read = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://evil.test", "sec-fetch-site": "cross-site" } });
    assert.notEqual(read.statusCode, 403);

    // Every route is covered, including ones registered after the hook's neighbours.
    const members = await post("/api/admin/members/00000000-0000-4000-8000-000000000002/role", {
      origin: "https://evil.test", "sec-fetch-site": "cross-site",
    });
    assert.equal(members.statusCode, 403);
    assert.equal(members.json().error, REFUSED);
  } finally {
    Object.assign(config, previous);
    await app.close();
  }
});
