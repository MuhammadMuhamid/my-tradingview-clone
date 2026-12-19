/**
 * R20-02: each account's Screener list and view are its own.
 *
 * Through the real HTTP API behind the real session gate, against a real
 * PostgreSQL: an ordinary account chooses one of ITS watchlists as its
 * Screener universe and a column set; another account cannot choose that list,
 * sees only its own choice, and a deleted list falls back to the starter list.
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_screener_prefs`;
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

test("an account's Screener list and view are its own, validated, and fall back when the list goes", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { SESSION_COOKIE, hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "screener-prefs-test-secret-0000000000000000000", allowSignups: true,
    adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "",
  });
  t.after(() => Object.assign(config, previous));
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  const cookieOf = (res: { headers: Record<string, unknown> }) => {
    const found = [res.headers["set-cookie"]].flat().filter(Boolean)
      .map((c) => /^srtrend_session=([^;]+)/.exec(String(c))?.[1]).find(Boolean);
    return found ? `${SESSION_COOKIE}=${found}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: unknown) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({
      method: method as "GET", url, headers: cookie ? { cookie } : {},
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  };
  const signUp = async (n: number) => {
    const res = await call(null, "POST", "/api/auth/signup", { email: `scr${n}@example.com`, password: "correct horse battery", displayName: `S ${n}` });
    assert.equal(res.statusCode, 201, res.body);
    return { cookie: cookieOf(res)!, id: (res.json() as { user: { id: string } }).user.id };
  };
  const a = await signUp(1);
  const b = await signUp(2);
  const SPX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";

  // Never chosen: the shared starter list and the Overview columns.
  const fresh = { watchlistId: null, columnSet: "overview" };
  assert.deepEqual((await call(a.cookie, "GET", "/api/scanner/preferences")).json(), fresh);
  assert.deepEqual((await call(a.cookie, "GET", "/api/scanner/mine")).json(), { universe: { kind: "starter" }, preferences: fresh });

  // A chooses its own list (an ordinary account: no operator capability needed).
  const made = await call(a.cookie, "POST", "/api/watchlists", { name: "My screen", symbols: [SPX] });
  assert.equal(made.statusCode, 201, made.body);
  const listId = (made.json() as { id: string }).id;
  const put = await call(a.cookie, "PUT", "/api/scanner/preferences", { watchlistId: listId, columnSet: "technicals" });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(put.json(), { watchlistId: listId, columnSet: "technicals" });
  // An index on the list is named and left out, with the reason; nothing is scanned for it.
  const mine = (await call(a.cookie, "GET", "/api/scanner/mine")).json() as Record<string, unknown>;
  assert.deepEqual(mine.universe, { kind: "watchlist", id: listId, name: "My screen", markets: 0, listed: 1 });
  assert.deepEqual(mine.skipped, [{ symbol: SPX, reason: "Index charts are not scored by the Screener." }]);
  assert.deepEqual(mine.rows, []);

  // B cannot choose A's list (not found, as for any id that is not B's), and sees only its own choice.
  const steal = await call(b.cookie, "PUT", "/api/scanner/preferences", { watchlistId: listId });
  assert.equal(steal.statusCode, 404, steal.body);
  assert.deepEqual((await call(b.cookie, "GET", "/api/scanner/preferences")).json(), fresh);
  assert.equal((await call(b.cookie, "PUT", "/api/scanner/preferences", { columnSet: "performance" })).statusCode, 200);
  assert.deepEqual((await call(a.cookie, "GET", "/api/scanner/preferences")).json(), { watchlistId: listId, columnSet: "technicals" });
  assert.deepEqual((await call(b.cookie, "GET", "/api/scanner/preferences")).json(), { watchlistId: null, columnSet: "performance" });

  // Refused: unknown fields, a malformed id, an unknown view.
  for (const bad of [{ watchlistId: "x" }, { columnSet: "heatmap" }, { userId: a.id }, { watchlistId: 5 }]) {
    const res = await call(a.cookie, "PUT", "/api/scanner/preferences", bad);
    assert.equal(res.statusCode, 400, `${JSON.stringify(bad)} → ${res.statusCode} ${res.body}`);
  }
  assert.equal((await call(null, "GET", "/api/scanner/preferences")).statusCode, 401);

  // Review L1: two quick changes of different fields both stick (no read-modify-write loss).
  await Promise.all([
    call(a.cookie, "PUT", "/api/scanner/preferences", { columnSet: "checklist" }),
    call(a.cookie, "PUT", "/api/scanner/preferences", { watchlistId: null }),
  ]);
  assert.deepEqual((await call(a.cookie, "GET", "/api/scanner/preferences")).json(), { watchlistId: null, columnSet: "checklist" });
  assert.equal((await call(a.cookie, "PUT", "/api/scanner/preferences", { columnSet: "technicals" })).statusCode, 200);
  // A refused list leaves the stored view untouched.
  assert.equal((await call(a.cookie, "PUT", "/api/scanner/preferences", { watchlistId: listId, columnSet: "overview" })).statusCode, 200);
  assert.equal((await call(b.cookie, "PUT", "/api/scanner/preferences", { watchlistId: listId, columnSet: "checklist" })).statusCode, 404);
  assert.deepEqual((await call(b.cookie, "GET", "/api/scanner/preferences")).json(), { watchlistId: null, columnSet: "performance" });
  assert.equal((await call(a.cookie, "PUT", "/api/scanner/preferences", { columnSet: "technicals" })).statusCode, 200);

  // Back to the starter list explicitly, then again by deleting the list.
  assert.equal((await call(a.cookie, "PUT", "/api/scanner/preferences", { watchlistId: null })).statusCode, 200);
  assert.equal((await call(a.cookie, "PUT", "/api/scanner/preferences", { watchlistId: listId })).statusCode, 200);
  assert.equal((await call(a.cookie, "DELETE", `/api/watchlists/${listId}`)).statusCode, 204);
  assert.deepEqual((await call(a.cookie, "GET", "/api/scanner/preferences")).json(), { watchlistId: null, columnSet: "technicals" });

  // The row goes with the account.
  await query("DELETE FROM users WHERE id = $1", [b.id]);
  assert.equal((await query("SELECT 1 FROM screener_preferences WHERE user_id = $1", [b.id])).rowCount, 0);
});
