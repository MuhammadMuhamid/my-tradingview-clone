/**
 * R20-Q1 (owner decision 2026-12-20 §3): manual PAPER orders from the chart
 * ticket, end to end against a real PostgreSQL.
 *
 * Market data comes from LABELLED FIXTURE providers registered in a fresh
 * provider registry (crypto spot with trade bars, a stock with a session
 * calendar, an FX pair with bid/ask bars), so every price, bar time and age is
 * exact. `globalThis.fetch` is replaced by a spy that fails the test if
 * anything tries the network while orders are placed.
 *
 * Part 1 drives the route directly (two accounts by a fixture user hook).
 * Part 2 boots the real server behind the real session gate and proves an
 * ordinary account reaches its own paper book and never another's.
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import Fastify from "fastify";
import type { MarketDataProviderAdapter } from "../src/market/provider";
import type { CanonicalInstrument } from "../src/market/model";
import type { Candle } from "../src/types/market";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_manual_paper`;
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

const MIN = 60_000;
/** A minute boundary + 20 s: the last fully closed bar opened two minutes before `T0`'s minute. */
const T0 = Date.UTC(2026, 11, 16, 15, 30, 20); // Wednesday 10:30:20 New York
const BTC = "instrument:v1:PAPERFIX:spot:BTC:USD:USD:spot";
const SLOW = "instrument:v1:PAPERFIX:spot:SLOW:USD:USD:spot"; // last trade 8 minutes ago
const DEAD = "instrument:v1:PAPERFIX:spot:DEAD:USD:USD:spot"; // no bars at all
const AAPL = "instrument:v1:PAPERFIX_EQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:PAPERFIX_FX:fx_pair:EUR:USD:USD:cash";
/** R22-02: an FX source that publishes mid prices only (no bid/ask bars). */
const GBPUSD_MID = "instrument:v1:PAPERFIX_MID:fx_pair:GBP:USD:USD:cash";

function instrument(canonicalId: string, providerId: string, providerSymbol: string, extra: Partial<CanonicalInstrument> = {}): CanonicalInstrument {
  const [, , venueId, instrumentType, baseAsset, quoteAsset] = canonicalId.split(":");
  return { identity: { canonicalId, venueId, instrumentType, baseAsset, quoteAsset, settlementAsset: quoteAsset },
    listing: { providerId, providerSymbol, status: "active" }, derivative: { kind: "none" }, ...extra } as unknown as CanonicalInstrument;
}

function bars(from: number, to: number, priceAt: (openTime: number) => number | null): Candle[] {
  const out: Candle[] = [];
  for (let t = Math.ceil(from / MIN) * MIN; t <= to; t += MIN) {
    const p = priceAt(t);
    if (p !== null) out.push({ openTime: t, open: p, high: p, low: p, close: p, volume: 1 } as Candle);
  }
  return out;
}

function provider(id: string, venue: string, listed: CanonicalInstrument[], extra: Partial<MarketDataProviderAdapter>,
  fetch: (symbol: string, from: number, to: number) => Candle[]): MarketDataProviderAdapter {
  return { id, label: `Fixture ${venue}`, venueIds: [venue],
    healthPolicy: { staleAfterMs: 60_000, unavailableAfterFailures: 3 },
    catalog: { availability: { support: "supported" }, list: async () => listed, metadata: async () => listed },
    candles: { availability: { support: "supported" }, resolutions: ["1m"], closedBarsOnly: false,
      pagination: { maxPageSize: 1000, direction: "forward" }, stream: { support: "unsupported", reason: "fixture" },
      fetch: async (symbol: string, _i: unknown, from: number, to: number) => fetch(symbol, from, to) },
    ...extra } as unknown as MarketDataProviderAdapter;
}

/** Set once the first test has migrated this file's database. */
let databaseReady = false;
after(async () => { if (databaseReady) await (await import("../src/db/pool")).closePool(); });

test("manual PAPER orders: exact simulation, honest refusals, idempotency, Journal and account isolation", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { query } = await import("../src/db/pool");
  const { ProviderRegistry } = await import("../src/market/registry");
  const { paperTradingRoutes } = await import("../src/api/routes/paperTrading");
  const { journalRoutes } = await import("../src/api/routes/journal");
  const { setShariahMode } = await import("../src/shariah/mode");
  const { equityCalendarDate } = await import("../src/market/usEquities");
  await migrate();
  databaseReady = true;

  // ── labelled fixture market data ───────────────────────────────────────────
  let now = T0;
  const SELL_FROM = T0 + 5 * MIN; // BTC trades at 2000 before, 2400 from here on
  const btcPrice = (openTime: number) => (openTime < SELL_FROM ? 2000 : 2400);
  let equityOpen = true;
  const registry = new ProviderRegistry({ candleCache: { now: () => now } });
  registry.register(provider("paperfix-crypto", "PAPERFIX", [
    instrument(BTC, "paperfix-crypto", "BTC-USD"), instrument(SLOW, "paperfix-crypto", "SLOW-USD"),
    instrument(DEAD, "paperfix-crypto", "DEAD-USD"),
  ], {}, (symbol, from, to) => symbol === "BTC-USD" ? bars(from, to, btcPrice)
    : symbol === "SLOW-USD" ? bars(from, to, (o) => (o <= now - 9 * MIN ? 5 : null)) : []));
  registry.register(provider("paperfix-equities", "PAPERFIX_EQ", [
    instrument(AAPL, "paperfix-equities", "AAPL", { equity: { marketData: { defaultFeed: "iex", feedCoverage: "single_venue" } } } as never),
  ], { equities: { calendar: { days: async () => equityOpen
    ? [{ date: equityCalendarDate(now), open: new Date(now - 60 * MIN).toISOString(), close: new Date(now + 60 * MIN).toISOString() }]
    : [] } } } as never, (_s, from, to) => bars(from, to, () => 150)));
  const fx = provider("paperfix-fx", "PAPERFIX_FX", [instrument(EURUSD, "paperfix-fx", "EUR_USD")], {}, (_s, from, to) => bars(from, to, () => 1.1875));
  (fx.candles as { bidAsk?: unknown }).bidAsk = async (_s: string, _i: string, from: number, to: number) =>
    bars(from, to, () => 1).map((b) => ({ openTime: b.openTime, bidOpen: 1.125, askOpen: 1.25, bidClose: 1.125, askClose: 1.25 }));
  registry.register(fx);
  registry.register(provider("paperfix-mid", "PAPERFIX_MID", [instrument(GBPUSD_MID, "paperfix-mid", "GBP_USD")], {},
    (_s, from, to) => bars(from, to, () => 1.27)));

  const user = async (name: string) => (await query<{ id: string }>(
    "INSERT INTO users (display_name, role) VALUES ($1, 'user') RETURNING id", [name])).rows[0]!.id;
  const A = await user("Paper A");
  const B = await user("Paper B");
  await setShariahMode(A, "off");
  await setShariahMode(B, "off");

  const app = Fastify({ logger: false });
  // Fixture identity: the session gate is exercised in part 2.
  app.addHook("onRequest", async (req) => { req.user = { id: String(req.headers["x-fixture-user"]), role: "user", sessionVersion: 1 }; });
  await app.register(async (child) => paperTradingRoutes(child, { registry, now: () => now }));
  await app.register(async (child) => journalRoutes(child));
  t.after(() => app.close());

  // No network while orders are placed: every price comes from the fixtures above.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => { networkCalls += 1; throw new Error("network is forbidden in this test"); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  let n = 0;
  const key = () => `paper-key-${String(++n).padStart(8, "0")}`;
  const order = (who: string, body: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/paper-trading/orders", headers: { "x-fixture-user": who }, payload: body });
  const get = (who: string, url: string) => app.inject({ method: "GET", url, headers: { "x-fixture-user": who } });

  // ── quote: the reference the ticket shows before anything is submitted ─────
  const quote = await get(A, `/api/paper-trading/quote?instrument=${encodeURIComponent(BTC)}&side=BUY`);
  assert.equal(quote.statusCode, 200, quote.body);
  const lastClosedOpen = Math.floor(T0 / MIN) * MIN - MIN;
  assert.deepEqual(quote.json().reference, { price: 2000, basis: "last_close", barOpenAt: lastClosedOpen,
    barCloseAt: lastClosedOpen + MIN, ageMs: T0 - (lastClosedOpen + MIN), source: "Fixture PAPERFIX" });

  // ── crypto spot: market BUY, exact fill and fee ────────────────────────────
  const buyKey = key();
  const buyBody = { idempotencyKey: buyKey, instrument: BTC, side: "BUY", orderType: "MARKET", quantity: "0.5" };
  const buy = await order(A, buyBody);
  assert.equal(buy.statusCode, 201, buy.body);
  const bought = buy.json();
  assert.equal(bought.environment, "PAPER");
  assert.equal(bought.order.status, "filled");
  assert.equal(bought.order.fillPrice, 2000);
  assert.equal(bought.order.fillQuantity, 0.5);
  assert.equal(bought.order.quoteAmount, 1000);
  assert.equal(bought.order.fee, 1);
  assert.equal(bought.order.feeRatePct, 0.1);
  assert.equal(bought.order.reference.barOpenAt, lastClosedOpen);
  assert.equal(bought.position.qty, 0.5);
  assert.equal(bought.position.costBasis, 1001);

  // ── idempotency: a retry returns the stored outcome; other terms are refused ─
  const retry = await order(A, buyBody);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().replayed, true);
  assert.equal(retry.json().order.id, bought.order.id);
  const reused = await order(A, { ...buyBody, quantity: "0.6" });
  assert.equal(reused.statusCode, 409);
  assert.equal(reused.json().code, "idempotency_conflict");
  assert.equal(Number((await query("SELECT count(*) FROM manual_paper_orders WHERE user_id = $1", [A])).rows[0]!.count), 1);

  // A second BUY while long is refused (one position per instrument), and writes nothing.
  const add = await order(A, { ...buyBody, idempotencyKey: key() });
  assert.equal(add.statusCode, 409);
  assert.match(add.json().error, /already open/);

  // ── LIMIT: not crossed → recorded as not filled; never fills later ─────────
  const limitKey = key();
  now = SELL_FROM + 2 * MIN + 10_000; // BTC now references 2400
  const sellLimit = await order(A, { idempotencyKey: limitKey, instrument: BTC, side: "SELL", orderType: "LIMIT",
    quantity: "0.25", limitPrice: "2500" });
  assert.equal(sellLimit.statusCode, 201, sellLimit.body);
  assert.equal(sellLimit.json().order.status, "not_filled");
  assert.equal(sellLimit.json().order.fee, null);
  assert.equal(sellLimit.json().position.qty, 0.5, "an unfilled limit changes nothing");

  // ── Shariah Mode ON: BUY (new exposure) refused, SELL (exit) allowed ───────
  await setShariahMode(A, "enforce");
  const gatedBuy = await order(A, { idempotencyKey: key(), instrument: SLOW, side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(gatedBuy.statusCode, 403, gatedBuy.body);
  assert.equal(gatedBuy.json().code, "shariah_blocked");
  const gatedStock = await order(A, { idempotencyKey: key(), instrument: AAPL, side: "BUY", orderType: "MARKET", quantity: "10" });
  assert.equal(gatedStock.statusCode, 403);
  assert.match(gatedStock.json().error, /stock/);
  const exit = await order(A, { idempotencyKey: key(), instrument: BTC, side: "SELL", orderType: "MARKET", quantity: "0.5" });
  assert.equal(exit.statusCode, 201, exit.body);
  const sold = exit.json().order;
  assert.equal(sold.fillPrice, 2400);
  assert.equal(sold.quoteAmount, 1200);
  assert.equal(sold.fee, 1200 * 0.001);
  assert.equal(sold.realisedPnl, 1200 - 1200 * 0.001 - 1001);
  assert.equal(exit.json().position, null, "the paper position is closed");
  await setShariahMode(A, "off");

  // ── stock (regular session, its own calendar) and FX (ask to buy, bid to sell) ─
  const stock = await order(A, { idempotencyKey: key(), instrument: AAPL, side: "BUY", orderType: "MARKET", quantity: "10" });
  assert.equal(stock.statusCode, 201, stock.body);
  assert.equal(stock.json().order.fillPrice, 150);
  assert.equal(stock.json().order.fee, 1.5);
  assert.match(stock.json().order.reference.source, /IEX feed \(single venue\)/);
  const fxBuy = await order(A, { idempotencyKey: key(), instrument: EURUSD, side: "BUY", orderType: "MARKET", quantity: "1000" });
  assert.equal(fxBuy.statusCode, 201, fxBuy.body);
  assert.equal(fxBuy.json().order.reference.basis, "ask_close");
  assert.equal(fxBuy.json().order.fillPrice, 1.25);
  assert.equal(fxBuy.json().order.fee, 1.25);
  const fxSell = await order(A, { idempotencyKey: key(), instrument: EURUSD, side: "SELL", orderType: "MARKET", quantity: "1000" });
  assert.equal(fxSell.json().order.reference.basis, "bid_close");
  assert.equal(fxSell.json().order.fillPrice, 1.125);

  // ── refusals: closed, stale, missing, unknown, derivative, malformed ───────
  equityOpen = false;
  const closed = await order(B, { idempotencyKey: key(), instrument: AAPL, side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(closed.statusCode, 422);
  assert.equal(closed.json().code, "market_closed");
  equityOpen = true;
  const stale = await order(B, { idempotencyKey: key(), instrument: SLOW, side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(stale.statusCode, 422, stale.body);
  assert.equal(stale.json().code, "stale_reference");
  assert.match(stale.json().error, /old/);
  const missing = await order(B, { idempotencyKey: key(), instrument: DEAD, side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(missing.statusCode, 422);
  assert.equal(missing.json().code, "stale_reference");
  const unknown = await order(B, { idempotencyKey: key(), instrument: "instrument:v1:PAPERFIX:spot:NOPE:USD:USD:spot",
    side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(unknown.statusCode, 404);
  const perp = await order(B, { idempotencyKey: key(), instrument: "instrument:v1:PAPERFIX:perpetual:BTC:USD:USD:perpetual",
    side: "BUY", orderType: "MARKET", quantity: "1" });
  assert.equal(perp.statusCode, 422);
  assert.equal(perp.json().code, "type_not_simulated");
  // R22-02: FX/metals need an authentic bid and ask; a mid-only source is refused, both sides, never priced from the mid.
  for (const side of ["BUY", "SELL"] as const) {
    const midOnly = await order(B, { idempotencyKey: key(), instrument: GBPUSD_MID, side, orderType: "MARKET", quantity: "1000" });
    assert.equal(midOnly.statusCode, 422, midOnly.body);
    assert.equal(midOnly.json().code, "no_bid_ask");
    assert.match(midOnly.json().error, /Only mid prices/);
  }
  const bad = await order(B, { idempotencyKey: key(), instrument: BTC, side: "BUY", orderType: "MARKET", quantity: "-1" });
  assert.equal(bad.statusCode, 400);
  assert.equal(Number((await query("SELECT count(*) FROM manual_paper_orders WHERE user_id = $1", [B])).rows[0]!.count), 0,
    "no refused order was simulated or recorded");

  // ── isolation: B never sees or replays A's paper book ──────────────────────
  const bState = await get(B, "/api/paper-trading/state");
  assert.deepEqual([bState.json().orders, bState.json().positions], [[], []]);
  // A's idempotency key is A's: B using it creates B's own order, never A's outcome.
  const bSame = await order(B, { ...buyBody });
  assert.equal(bSame.statusCode, 201, bSame.body);
  assert.notEqual(bSame.json().order.id, bought.order.id);
  // A body cannot name another account.
  const forged = await order(B, { idempotencyKey: key(), instrument: AAPL, side: "BUY", orderType: "MARKET", quantity: "1", userId: A, owner: A });
  assert.equal(forged.statusCode, 201);
  assert.equal((await query("SELECT user_id FROM manual_paper_orders WHERE id = $1", [forged.json().order.id])).rows[0]!.user_id, B);
  const aState = (await get(A, "/api/paper-trading/state")).json();
  assert.equal(aState.environment, "PAPER");
  assert.ok(aState.orders.every((o: { id: number }) => o.id !== bSame.json().order.id && o.id !== forged.json().order.id));
  assert.deepEqual(aState.positions.map((p: { instrumentId: string }) => p.instrumentId), [AAPL]);

  assert.equal(networkCalls, 0, "no network request was made while simulating");
  globalThis.fetch = realFetch;

  // ── Journal: PAPER rows with their assumptions, the account's own only ─────
  const day = new Date(Date.now()).toISOString().slice(0, 10);
  const journal = await get(A, `/api/journal?source=PAPER&from=${day}&to=${day}&limit=100`);
  assert.equal(journal.statusCode, 200, journal.body);
  const rows = journal.json().rows as Array<Record<string, unknown>>;
  const paperRows = rows.filter((row) => String(row.id).startsWith("manual-paper:"));
  assert.equal(paperRows.length, 6, "A's six recorded paper orders");
  assert.ok(paperRows.every((row) => row.source === "PAPER" && row.environment === "PAPER" && row.deploymentId === null));
  const closedTrade = paperRows.find((row) => row.kind === "CLOSED_TRADE" && row.symbol === BTC)!;
  assert.equal(closedTrade.realizedPnl, sold.realisedPnl);
  assert.equal(closedTrade.fees, 1 + 1200 * 0.001);
  assert.match(String(closedTrade.evidenceDetail), /the close 2400 of the 1-minute bar/);
  assert.match(String(closedTrade.evidenceDetail), /Fee 0\.1% per side; no slippage modelled/);
  assert.match(String(closedTrade.evidenceDetail), /No exchange, broker or Bot order was sent/);
  const unfilled = paperRows.find((row) => row.title === "Manual paper limit not filled")!;
  assert.match(String(unfilled.evidenceDetail), /never fill later/);
  assert.ok((journal.json().limitations as string[]).some((line) => /Manual paper orders are simulated/.test(line)));
  assert.equal(journal.json().summary.real.knownRealizedRows, 0, "paper is never counted as real money");
  assert.equal(journal.json().summary.paper.knownRealizedRows, 2);
  const bJournal = (await get(B, `/api/journal?source=PAPER&from=${day}&to=${day}&limit=100`)).json();
  assert.ok((bJournal.rows as Array<{ id: string }>).every((row) => !paperRows.some((a) => a.id === row.id)));
  // The Journal's symbol filter matches a paper row by its ticker.
  const filtered = (await get(A, `/api/journal?source=PAPER&from=${day}&to=${day}&symbol=EURUSD`)).json();
  assert.deepEqual([...new Set((filtered.rows as Array<{ symbol: string }>).map((row) => row.symbol))], [EURUSD]);
});

test("through the real session gate an ordinary account reaches only its own paper book", async (t) => {
  // Same database as above, migrated by the first test.
  if (!databaseReady && !process.env.CI) { t.skip("no local PostgreSQL"); return; }
  assert.ok(databaseReady, "the first test prepared the database");
  const { query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { SESSION_COOKIE, hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom };
  Object.assign(config, { authEnabled: true, sessionSecret: "manual-paper-test-secret-000000000000000000000",
    allowSignups: true, adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "" });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());
  const call = (cookie: string | null, method: string, url: string, payload?: unknown) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "GET", url, headers: cookie ? { cookie } : {},
      ...(payload !== undefined ? { payload: payload as object } : {}) });
  };
  const signUp = async (n: number) => {
    const res = await call(null, "POST", "/api/auth/signup", { email: `paper${n}@example.com`, password: "correct horse battery", displayName: `P ${n}` });
    assert.equal(res.statusCode, 201, res.body);
    const raw = [res.headers["set-cookie"]].flat().map((c) => /^srtrend_session=([^;]+)/.exec(String(c))?.[1]).find(Boolean);
    return { cookie: `${SESSION_COOKIE}=${raw}`, id: (res.json() as { user: { id: string } }).user.id };
  };
  const a = await signUp(1);
  const b = await signUp(2);
  await query(`INSERT INTO manual_paper_orders (user_id, idempotency_key, terms_hash, instrument_id, instrument_type, provider_id,
      side, order_type, quantity, reference_price, reference_basis, reference_bar_open_at, reference_bar_close_at,
      reference_age_ms, reference_source, fee_rate_pct, status, fill_price, fill_quantity, quote_amount, fee,
      position_qty_after, cost_basis_after, entry_price_after)
    VALUES ($1, 'gate-key-0000000000001', 'h', $2, 'spot', 'fixture', 'BUY', 'MARKET', 1, 10, 'last_close', now(), now(),
      0, 'Fixture', 0.1, 'filled', 10, 1, 10, 0.01, 1, 10.01, 10)`, [a.id, BTC]);
  assert.equal((await call(null, "GET", "/api/paper-trading/state")).statusCode, 401);
  const own = await call(a.cookie, "GET", "/api/paper-trading/state");
  assert.equal(own.statusCode, 200, own.body);
  assert.equal(own.json().orders.length, 1);
  const other = await call(b.cookie, "GET", `/api/paper-trading/state?instrument=${encodeURIComponent(BTC)}`);
  assert.equal(other.statusCode, 200, other.body);
  assert.deepEqual([other.json().orders, other.json().positions], [[], []]);
  // A malformed order from an ordinary account reaches the route (validation), not a 403.
  const malformed = await call(b.cookie, "POST", "/api/paper-trading/orders", { idempotencyKey: "short" });
  assert.equal(malformed.statusCode, 400, malformed.body);
});
