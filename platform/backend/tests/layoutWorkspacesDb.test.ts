/**
 * R23 S4: named layouts — copy and new are creations, never silent overwrites.
 *
 * `POST /api/layouts` upserts by name (legacy import and deployment sync rely
 * on that). "Make a copy…" and "Create new layout…" used the same call, so a
 * copy named like an existing layout silently REPLACED that layout's charts,
 * studies and sync choices. They now ask for `createOnly` and get 409 instead.
 * A rename onto a taken name is a 409 too (it was a 500), and every layout id
 * stays its owner's alone: another account's id reads, writes, copies and
 * deletes nothing. Own database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_layout_workspaces`;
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

test("layout copies are independent creations, renames cannot collide, and ids are the owner's alone", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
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
    authEnabled: true, sessionSecret: "layout-workspace-test-secret-0000000000000000", allowSignups: true,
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
      method: method as "GET", url,
      headers: { ...(cookie ? { cookie } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  };
  const signUp = async (n: number) => {
    const res = await call(null, "POST", "/api/auth/signup", { email: `lay${n}@example.com`, password: "correct horse battery", displayName: `L ${n}` });
    assert.equal(res.statusCode, 201, res.body);
    return { cookie: cookieOf(res)!, id: (res.json() as { user: { id: string } }).user.id };
  };
  const a = await signUp(1);
  const b = await signUp(2);

  const workspace = (presetId: string, symbols: string[]) => ({
    panes: { version: 2, presetId, activePaneId: "p1", maximizedPaneId: null,
      panes: symbols.map((symbol, i) => ({ id: `p${i + 1}`, symbol, interval: "1h", chartType: "candles", bars: 1000, maLines: [] })) },
    studies: { p1: [{ key: "n1", studyId: "rsi", inputs: { length: 14 } }] },
    sync: { symbol: false, interval: true, crosshair: true, time: false, dateRange: false },
  });
  const layout = (name: string, extra: object = {}) => ({
    name, symbol: "BTCUSDT", timeframe: "1h", strategyKey: "sr_trend", ...extra,
  });

  // The original, with a two-chart workspace.
  const original = await call(a.cookie, "POST", "/api/layouts", layout("Desk", { workspace: workspace("2-cols", ["BTCUSDT", "ETHUSDT"]) }));
  assert.equal(original.statusCode, 201, original.body);
  const originalRow = original.json() as { id: string; revision: string; workspace: unknown };

  // A copy under the SAME name (any case) is refused, and the original is untouched.
  const clash = await call(a.cookie, "POST", "/api/layouts",
    { ...layout(" desk ", { workspace: workspace("1", ["SOLUSDT"]) }), createOnly: true });
  assert.equal(clash.statusCode, 409, clash.body);
  assert.match((clash.json() as { error: string }).error, /already have a layout named/i);
  // Typed, so the client never mistakes it for a stale-revision conflict (also a 409).
  assert.equal((clash.json() as { code: string }).code, "layout_name_taken");
  const afterClash = (await call(a.cookie, "GET", `/api/layouts/${originalRow.id}`)).json() as { revision: string; workspace: unknown };
  assert.equal(afterClash.revision, originalRow.revision, "a refused copy must not bump the original");
  assert.deepEqual(afterClash.workspace, originalRow.workspace);

  // A copy under a new name is a NEW row, and editing it leaves the original alone.
  const copy = await call(a.cookie, "POST", "/api/layouts",
    { ...layout("Desk copy", { workspace: workspace("2-cols", ["BTCUSDT", "ETHUSDT"]) }), createOnly: true });
  assert.equal(copy.statusCode, 201, copy.body);
  const copyRow = copy.json() as { id: string; revision: string };
  assert.notEqual(copyRow.id, originalRow.id);
  const edited = await call(a.cookie, "PATCH", `/api/layouts/${copyRow.id}`,
    { workspace: workspace("4-grid", ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"]), baseRevision: copyRow.revision });
  assert.equal(edited.statusCode, 200, edited.body);
  const originalNow = (await call(a.cookie, "GET", `/api/layouts/${originalRow.id}`)).json() as { workspace: { panes: { presetId: string } } };
  assert.equal(originalNow.workspace.panes.presetId, "2-cols", "the copy is independent of the original");

  // Without createOnly the legacy upsert still updates by name (deployment sync, legacy import).
  const upsert = await call(a.cookie, "POST", "/api/layouts", layout("Desk"));
  assert.equal(upsert.statusCode, 201);
  assert.equal((upsert.json() as { id: string }).id, originalRow.id);

  // Renaming onto a taken name is a 409 with a sentence, not a 500.
  const rename = await call(a.cookie, "PATCH", `/api/layouts/${copyRow.id}`, { name: "DESK" });
  assert.equal(rename.statusCode, 409, rename.body);
  assert.match((rename.json() as { error: string }).error, /already have a layout named/i);
  assert.equal((rename.json() as { code: string }).code, "layout_name_taken");

  // Another account may use the same name: names are per account.
  const bSame = await call(b.cookie, "POST", "/api/layouts", { ...layout("Desk"), createOnly: true });
  assert.equal(bSame.statusCode, 201, bSame.body);

  // And B can do nothing with A's ids — read, save over, rename, delete.
  for (const probe of [
    await call(b.cookie, "GET", `/api/layouts/${originalRow.id}`),
    await call(b.cookie, "PATCH", `/api/layouts/${originalRow.id}`, { workspace: workspace("1", ["SOLUSDT"]) }),
    await call(b.cookie, "PATCH", `/api/layouts/${originalRow.id}`, { name: "mine now" }),
    await call(b.cookie, "DELETE", `/api/layouts/${originalRow.id}`),
  ]) assert.equal(probe.statusCode, 404, probe.body);
  const bList = (await call(b.cookie, "GET", "/api/layouts")).json() as { id: string }[];
  assert.ok(!bList.some((l) => l.id === originalRow.id || l.id === copyRow.id), "A's layouts never list for B");
  const aStill = (await call(a.cookie, "GET", `/api/layouts/${originalRow.id}`)).json() as { name: string };
  assert.equal(aStill.name, "Desk");
});
