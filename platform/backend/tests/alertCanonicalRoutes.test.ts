/**
 * OWNER17 AL-01: the alert routes over the shared market layer, against a real
 * (own, suffixed) test database with an injected admitter — no network.
 *
 *   - a non-Binance id is admitted by the market layer, stored under its exact
 *     id with the admitting provider; Coinbase and Kraken BTC/USD are two alerts;
 *   - the admitter's refusal is the route's answer, in its own words, and
 *     nothing is stored;
 *   - an edit is re-admitted (an intrabar cadence off Binance is refused);
 *   - ownership is unchanged: one account neither sees nor edits another's;
 *   - Binance Spot is not asked of the admitter at all.
 *
 * Before AL-01 the first case answered 422 "this alert runner supports
 * Binance Spot only".
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_al01`;
const ownUrl = new URL(base.toString());
ownUrl.pathname = `/${target}`;
process.env.DATABASE_URL = ownUrl.toString();

async function prepare(): Promise<string | null> {
  const maintenance = new URL(base.toString());
  maintenance.pathname = "/postgres";
  const admin = new Pool({ connectionString: maintenance.toString(), connectionTimeoutMillis: 2_000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(target)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${JSON.stringify(target)}`);
    return null;
  } catch (error) {
    return `no local PostgreSQL (${(error as Error).message})`;
  } finally {
    await admin.end();
  }
}

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:BTC:USD:USD:spot";

test("alert routes admit, store and refuse non-Binance markets by their exact id", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { createUser } = await import("../src/repositories/users");
  const { maAlertRoutesFor } = await import("../src/api/routes/maAlerts");
  const Fastify = (await import("fastify")).default;
  after(() => closePool());
  await migrate();

  const alice = await createUser({ email: "alice-al01@example.com", displayName: "alice" });
  const bob = await createUser({ email: "bob-al01@example.com", displayName: "bob" });

  const asked: Array<{ id: string; frequency: string; timeframe: string }> = [];
  const admitCanonical = async (canonicalId: string, check: { frequency: string; timeframe: string }) => {
    asked.push({ id: canonicalId, frequency: check.frequency, timeframe: check.timeframe });
    if (check.frequency !== "once_per_bar_close" && check.frequency !== "once_only") {
      return { ok: false as const, status: 422 as const, error: "Alerts on Coinbase BTC/USD are evaluated when each bar closes." };
    }
    const providerId = canonicalId.includes(":KRAKEN:") ? "kraken-spot" : "coinbase-spot";
    return { ok: true as const, providerId, market: {} as never };
  };

  const previous = config.authEnabled;
  config.authEnabled = true;
  t.after(() => { config.authEnabled = previous; });
  const app = Fastify({ logger: false });
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    req.user = { id: req.headers["x-as"] === "bob" ? bob.id : alice.id, role: "user", sessionVersion: 1 };
  });
  await app.register(maAlertRoutesFor({ admitCanonical: admitCanonical as never }));
  await app.ready();
  t.after(() => app.close());

  const price = (symbol: string, over: Record<string, unknown> = {}) => ({
    symbol, timeframe: "1h", conditionKind: "price", targetPrice: 70_000, priceDirection: "cross_up",
    frequency: "once_per_bar_close", ...over,
  });
  const post = (payload: unknown, as = "alice") =>
    app.inject({ method: "POST", url: "/api/ma-alerts", payload: payload as object, headers: { "x-as": as } });

  // Coinbase and Kraken, same pair: two alerts, each with its own provider and exact id.
  const cb = await post(price(COINBASE));
  assert.equal(cb.statusCode, 201, cb.body);
  assert.equal(cb.json().symbol, COINBASE.toUpperCase());
  assert.equal(cb.json().canonicalInstrumentId, COINBASE);
  assert.equal(cb.json().providerId, "coinbase-spot");
  assert.equal(cb.json().priceBasis, "last");
  const kr = await post(price(KRAKEN));
  assert.equal(kr.statusCode, 201, kr.body);
  assert.equal(kr.json().providerId, "kraken-spot");
  assert.notEqual(kr.json().id, cb.json().id, "a different venue is a different alert");

  // A moving-average alert on the same market.
  const ma = await post({ symbol: COINBASE, timeframe: "4h", conditionKind: "ma", maType: "ema", maLength: 50,
    mode: "cross_up", frequency: "once_only" });
  assert.equal(ma.statusCode, 201, ma.body);

  // Refusals come back as the admitter's words; nothing is stored.
  const intrabar = await post(price(COINBASE, { frequency: "once_per_bar", targetPrice: 71_000 }));
  assert.equal(intrabar.statusCode, 422);
  assert.match(intrabar.json().error, /evaluated when each bar closes/);
  const perp = await post(price("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual"));
  assert.equal(perp.statusCode, 422);
  assert.match(perp.json().error, /perpetual futures contract/);
  assert.doesNotMatch(perp.json().error, /Binance Spot only/);

  // Binance Spot is not asked of the market layer.
  const before = asked.length;
  const binance = await post(price("BTCUSDT"));
  assert.equal(binance.statusCode, 201, binance.body);
  assert.equal(binance.json().providerId, "binance-spot");
  assert.equal(asked.length, before);

  // The list shows each row; canonical rows carry a feedStatus (null until the runner looks), Binance rows null.
  const list = await app.inject({ method: "GET", url: "/api/ma-alerts", headers: { "x-as": "alice" } });
  assert.equal(list.statusCode, 200);
  const rows = list.json() as Array<{ id: string; symbol: string; feedStatus: unknown }>;
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => "feedStatus" in r));
  const filtered = await app.inject({ method: "GET", url: `/api/ma-alerts?symbol=${encodeURIComponent(KRAKEN)}`,
    headers: { "x-as": "alice" } });
  assert.deepEqual((filtered.json() as Array<{ id: string }>).map((r) => r.id), [kr.json().id],
    "a symbol filter names one venue's market, never the other's");

  // An edit is re-admitted: an intrabar cadence is refused, the timeframe change is allowed.
  const patch = (id: string, payload: unknown, as = "alice") =>
    app.inject({ method: "PATCH", url: `/api/ma-alerts/${id}`, payload: payload as object, headers: { "x-as": as } });
  const badEdit = await patch(cb.json().id, { frequency: "once_per_minute" });
  assert.equal(badEdit.statusCode, 422, badEdit.body);
  assert.match(badEdit.json().error, /evaluated when each bar closes/);
  const badTf = await patch(cb.json().id, { timeframe: "1s" });
  assert.equal(badTf.statusCode, 400, badTf.body); // not an alert resolution at all
  const goodEdit = await patch(cb.json().id, { timeframe: "4h" });
  assert.equal(goodEdit.statusCode, 200, goodEdit.body);
  assert.equal(goodEdit.json().timeframe, "4h");
  assert.equal(goodEdit.json().providerId, "coinbase-spot");
  // Moving it to the other venue re-admits and stores that venue's provider.
  const moved = await patch(cb.json().id, { symbol: KRAKEN, targetPrice: 72_000 });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().canonicalInstrumentId, KRAKEN);
  assert.equal(moved.json().providerId, "kraken-spot");

  // Review F4: any re-enable re-admits, however `enabled` is spelled.
  const beforeRearm = asked.length;
  const paused = await patch(kr.json().id, { enabled: false });
  assert.equal(paused.statusCode, 200, paused.body);
  assert.equal(asked.length, beforeRearm, "pausing asks nothing");
  const rearmed = await patch(kr.json().id, { enabled: 1 });
  assert.equal(rearmed.statusCode, 200, rearmed.body);
  assert.equal(asked.length, beforeRearm + 1, "a truthy re-enable is re-admitted");

  // Ownership is unchanged: bob sees none of alice's alerts and cannot edit them.
  const bobList = await app.inject({ method: "GET", url: "/api/ma-alerts", headers: { "x-as": "bob" } });
  assert.deepEqual(bobList.json(), []);
  const bobEdit = await patch(kr.json().id, { timeframe: "4h" }, "bob");
  assert.equal(bobEdit.statusCode, 404, bobEdit.body);
  // Bob's own alert on the same market is his, distinct from alice's.
  const bobs = await post(price(KRAKEN), "bob");
  assert.equal(bobs.statusCode, 201, bobs.body);
  assert.notEqual(bobs.json().id, kr.json().id);
  assert.equal(bobs.json().userId, bob.id);

  // Review F6: on a host Binance refuses, a Binance Spot row says it will not fire — and stays Binance.
  const { setKnownMarketDataReach } = await import("../src/data/marketDataReach");
  const { BINANCE_REFUSED_ALERT } = await import("../src/api/routes/maAlerts");
  t.after(() => setKnownMarketDataReach(null));
  setKnownMarketDataReach({ provider: "binance-spot", label: "Binance Spot", host: "api.binance.com",
    state: "refused_here", sentence: "x", detail: "api.binance.com answered HTTP 451 (restricted location).",
    checkedAt: "2026-12-17T19:00:00.000Z" });
  const refusedList = (await app.inject({ method: "GET", url: "/api/ma-alerts", headers: { "x-as": "alice" } }))
    .json() as Array<{ id: string; symbol: string; providerId: string; feedStatus: { state: string; message: string; detail: string } | null }>;
  const binanceRow = refusedList.find((r) => r.id === binance.json().id)!;
  assert.equal(binanceRow.symbol, "BTCUSDT");
  assert.equal(binanceRow.providerId, "binance-spot", "never moved to another venue");
  assert.equal(binanceRow.feedStatus?.state, "unavailable");
  assert.equal(binanceRow.feedStatus?.message, BINANCE_REFUSED_ALERT);
  assert.match(binanceRow.feedStatus!.detail, /451/);
  assert.equal(refusedList.find((r) => r.id === kr.json().id)?.feedStatus, null, "a canonical row keeps the runner's own status");
  setKnownMarketDataReach(null);
  const quiet = (await app.inject({ method: "GET", url: "/api/ma-alerts", headers: { "x-as": "alice" } })).json() as
    Array<{ id: string; feedStatus: unknown }>;
  assert.equal(quiet.find((r) => r.id === binance.json().id)?.feedStatus, null, "nothing said while the state is unknown");
});
