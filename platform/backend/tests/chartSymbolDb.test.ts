/**
 * JOURNEYS-C: the chart symbol follows the account to a new browser.
 *
 * Through the real HTTP API behind the real session gate, against a real
 * PostgreSQL: an account's saved symbol is its own, a malformed one is
 * refused, an AI connection cannot read or write it, and deleting the account
 * deletes it. Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_chart_symbol`;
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

test("an account's chart symbol is saved for it alone, validated, and not reachable by an AI key", async (t) => {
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
    authEnabled: true, sessionSecret: "chart-symbol-test-secret-000000000000000000000", allowSignups: true,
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
  const call = (cookie: string | null, method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({
      method: method as "GET", url,
      headers: { ...(cookie ? { cookie } : {}), ...extra },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  };
  const signUp = async (n: number) => {
    const res = await call(null, "POST", "/api/auth/signup", { email: `sym${n}@example.com`, password: "correct horse battery", displayName: `S ${n}` });
    assert.equal(res.statusCode, 201, res.body);
    return { cookie: cookieOf(res)!, id: (res.json() as { user: { id: string } }).user.id };
  };
  const a = await signUp(1);
  const b = await signUp(2);
  const COINBASE_BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

  // Never chosen: null, not a default the server made up.
  assert.deepEqual((await call(a.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: null });

  const put = await call(a.cookie, "PUT", "/api/chart-state/symbol", { symbol: COINBASE_BTC });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual((await call(a.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: COINBASE_BTC });
  // Another account sees only its own (none), and its write does not touch A's.
  assert.deepEqual((await call(b.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: null });
  assert.equal((await call(b.cookie, "PUT", "/api/chart-state/symbol", { symbol: "ETHUSDT", userId: a.id })).statusCode, 200);
  assert.deepEqual((await call(a.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: COINBASE_BTC });
  assert.deepEqual((await call(b.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: "ETHUSDT" });

  // Refused: nothing, not a string, too long, or something the chart cannot open.
  for (const bad of [undefined, 5, "", "x".repeat(201), "NOPE:BTCUSDT", "instrument:v1:"]) {
    const res = await call(a.cookie, "PUT", "/api/chart-state/symbol", { symbol: bad });
    assert.equal(res.statusCode, 400, `${JSON.stringify(bad)} → ${res.statusCode}`);
  }
  assert.deepEqual((await call(a.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: COINBASE_BTC });

  // Signed out: refused by the session gate.
  assert.equal((await call(null, "GET", "/api/chart-state/symbol")).statusCode, 401);

  // An AI connection key ("Look and edit my charts") cannot read or write it.
  const { stepUpLimiter } = await import("../src/security/rateLimit");
  stepUpLimiter.reset(a.id);
  const made = await call(a.cookie, "POST", "/api/auth/ai-connections",
    { name: "Claude Code edit", access: "edit", credential: { password: "correct horse battery" } });
  assert.equal(made.statusCode, 201, made.body);
  const auth = { authorization: `Bearer ${(made.json() as { token: string }).token}` };
  assert.equal((await call(null, "GET", "/api/chart-state/panes/p1", undefined, auth)).statusCode, 200, "the key itself works");
  assert.equal((await call(null, "GET", "/api/chart-state/symbol", undefined, auth)).statusCode, 403);
  assert.equal((await call(null, "PUT", "/api/chart-state/symbol", { symbol: "SOLUSDT" }, auth)).statusCode, 403);
  assert.deepEqual((await call(a.cookie, "GET", "/api/chart-state/symbol")).json(), { symbol: COINBASE_BTC });

  // The column goes with the account row.
  await query("DELETE FROM users WHERE id = $1", [b.id]).catch(() => null);
  const left = await query<{ n: string }>("SELECT count(*) AS n FROM users WHERE chart_symbol = 'ETHUSDT'");
  assert.equal(Number(left.rows[0]!.n), 0);
});
