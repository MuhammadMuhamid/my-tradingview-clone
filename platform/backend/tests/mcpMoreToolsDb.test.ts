/**
 * MCP-03: the tools beyond V0 (`src/mcp/moreTools.ts`) through the official
 * MCP client against the REAL routes, session gate and PostgreSQL, as
 * `mcpServerDb.test.ts` does for V0.
 *
 * For every family — drawings, saved layouts, watchlists, alerts, research
 * jobs and script runs — it proves: the tools are offered only to a
 * connection whose person ticked that ability (an MCP-01 "edit" connection
 * gains nothing); the happy path; a stale revision is refused and changes
 * nothing; another account's ids are NOT_FOUND and its objects unchanged; a
 * connection revoked after admission but before commit writes nothing.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_more_tools`;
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

const USER_PASSWORD = "correct horse battery";
const ALL_EXTRA = ["drawings:write", "layouts:write", "watchlists:write", "alerts:write", "research:read", "research:run"];
const NEW_TOOLS = ["alert_create", "alert_delete", "alert_update", "drawing_create", "drawing_delete", "drawing_update",
  "layout_update", "research_cancel", "research_get", "research_list", "research_markets", "research_start", "research_strategies",
  "script_run", "watchlist_create", "watchlist_update"];

test("script run summaries are bounded", async () => {
  const { runSummaryOf } = await import("../src/mcp/moreTools");
  const n = 50_000;
  const times = Array.from({ length: n }, (_, i) => 1_700_000_000 + i * 60);
  const plots = Array.from({ length: 40 }, (_, k) => ({ title: `p${k}`, data: times.map((_, i) => (i % 7 === 0 ? null : i + k)) }));
  const out = runSummaryOf({ ok: true, meta: { kind: "indicator", title: "X" }, times, plots, shapes: new Array(900) }, 5);
  assert.equal(out.plots.length, 20, "at most 20 plots");
  assert.equal(out.plots_total, 40);
  assert.equal(out.plots[0]!.last.length, 5);
  assert.deepEqual(out.plots[0]!.last.at(-1), { time: new Date((1_700_000_000 + (n - 1) * 60) * 1000).toISOString(), value: n - 1 });
  assert.equal(out.plots[0]!.min, 1);
  assert.equal(out.markers, 900);
  assert.ok(JSON.stringify(out).length < 10_000, "kilobytes, not megabytes");
});

test("Trading Scene MCP tools beyond V0", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { platformApi } = await import("../src/mcp/platformApi");
  const { buildMcpServer } = await import("../src/mcp/tools");

  after(() => closePool());
  await migrate();

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret,
    allowSignups: config.allowSignups, emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-more-tools-test-session-secret-000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  // A normal account action between admission and the write handler.
  let beforeWrite: { route: string; action: () => Promise<void> } | undefined;
  app.addHook("preHandler", async (req) => {
    if (!req.aiToken || beforeWrite?.route !== `${req.method} ${req.routeOptions.url}`) return;
    const { action } = beforeWrite;
    beforeWrite = undefined;
    await action();
  });

  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...(cookie ? { cookie } : {}), ...headers },
      ...(payload ? { payload } : {}) });
  };
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: USER_PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    const raw = [res.headers["set-cookie"]].flat().filter(Boolean) as string[];
    const value = raw.map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined)!;
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: `srtrend_session=${value}` };
  };
  type Who = { id: string; cookie: string };
  const createToken = async (who: Who, access: "look" | "edit", extra: string[] = []) => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/auth/ai-connections",
      { name: `test ${access}`, access, extra, credential: { password: USER_PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { token: string; connection: { id: string; scopes: string[] } };
  };
  const revoke = (who: Who, id: string) => async () => {
    assert.equal((await call(who.cookie, "DELETE", `/api/auth/ai-connections/${id}`)).statusCode, 200);
  };

  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: url.pathname + url.search,
      headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, String(v));
    return new Response(res.statusCode === 204 || !res.body ? null : res.body, { status: res.statusCode, headers });
  };
  const connect = async (token: string) => {
    const api = platformApi("http://platform.test", token, injectFetch);
    const identity = (await api<Parameters<typeof buildMcpServer>[1]>("GET", "/api/auth/ai-connections/current")).body;
    const server = buildMcpServer(api, identity);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "ts-test", version: "1.0.0" });
    await client.connect(clientSide);
    t.after(() => client.close());
    return client;
  };
  type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
    await client.callTool({ name, arguments: args }) as Result;
  const errorCode = (r: Result) => (r.structuredContent?.error as { code?: string } | undefined)?.code;
  const sc = <T = Record<string, unknown>>(r: Result) => { assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent)); return r.structuredContent as T; };

  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");
  const adaFull = await createToken(ada, "edit", ALL_EXTRA);
  const full = await connect(adaFull.token);
  const bobFull = await connect((await createToken(bob, "edit", ALL_EXTRA)).token);
  /** A connection with every ability, revoked by `beforeWrite` during one write. */
  const doomed = async () => {
    const made = await createToken(ada, "edit", ALL_EXTRA);
    return { client: await connect(made.token), revoke: revoke(ada, made.connection.id) };
  };

  await t.test("the new tools are offered only to a connection whose person ticked them", async () => {
    const look = await connect((await createToken(ada, "look")).token);
    const edit = await connect((await createToken(ada, "edit")).token);
    const names = async (c: Client) => (await c.listTools()).tools.map((x) => x.name);
    for (const c of [look, edit]) {
      const offered = await names(c);
      assert.deepEqual(NEW_TOOLS.filter((n) => offered.includes(n)), [], "an MCP-01 style connection gains nothing");
    }
    const all = (await full.listTools()).tools;
    assert.deepEqual(NEW_TOOLS.filter((n) => !all.some((x) => x.name === n)), []);
    for (const x of all) {
      assert.ok(JSON.stringify(x.inputSchema).length < 5000, `${x.name} input schema under Codex's 5 kB cap`);
      assert.ok((x.description ?? "").length > 40, `${x.name} says what it does`);
    }
    for (const name of ["drawing_delete", "alert_delete"]) assert.equal(all.find((x) => x.name === name)!.annotations?.destructiveHint, true);
    for (const name of ["research_list", "research_get", "research_strategies", "research_markets"]) {
      assert.equal(all.find((x) => x.name === name)!.annotations?.readOnlyHint, true);
    }
    const readOnly = await connect((await createToken(ada, "look", ["research:read"])).token);
    const offered = await names(readOnly);
    assert.deepEqual(NEW_TOOLS.filter((n) => offered.includes(n)), ["research_get", "research_list", "research_markets", "research_strategies"]);
    const me = sc<{ abilities: string[] }>(await tool(full, "ts_whoami"));
    assert.ok(me.abilities.includes("run scripts on market data and start or cancel backtests and optimizations"), String(me.abilities));
  });

  await t.test("drawings: create, change, delete, undo; stale, locked, revoked and other accounts", async () => {
    const instrument = "BTCUSDT";
    assert.equal((await call(bob.cookie, "PUT", `/api/chart-state/drawings/${instrument}`,
      { drawings: [{ id: "bob", tool: "hline", points: [{ time: 1, price: 1 }], style: { color: "#000000", width: 1 } }], baseVersion: 0 })).statusCode, 200);
    const created = sc<{ version: number; created: { drawing_id: string }[]; change_set_id: string }>(await tool(full, "drawing_create", {
      instrument_id: instrument, base_version: 0,
      drawings: [{ tool: "trend", points: [{ time: "2026-12-01T00:00:00Z", price: 90000 }, { time: 1765065600, price: 95000 }], color: "#22aa44" },
        { tool: "hline", points: [{ time: 1765065600000, price: 100000 }], text: "Round number" }],
    }));
    assert.equal(created.version, 1);
    const stored = (await call(ada.cookie, "GET", `/api/chart-state/drawings/${instrument}`)).json() as { drawings: { id: string; tool: string; points: { time: number }[]; style: { color: string; text?: string } }[] };
    assert.deepEqual(stored.drawings.map((d) => d.tool), ["trend", "hline"]);
    assert.deepEqual(stored.drawings[0]!.points.map((p) => p.time), [Date.parse("2026-12-01T00:00:00Z") / 1000, 1765065600], "anchors in chart seconds");
    assert.equal(stored.drawings[1]!.style.text, "Round number");
    const [lineId, levelId] = created.created.map((d) => d.drawing_id);

    assert.equal(errorCode(await tool(full, "drawing_create", { instrument_id: instrument, base_version: 0,
      drawings: [{ tool: "vline", points: [{ time: 1, price: 1 }] }] })), "STALE_REVISION");
    assert.equal(errorCode(await tool(full, "drawing_create", { instrument_id: instrument, base_version: 1,
      drawings: [{ tool: "trend", points: [{ time: 1, price: 1 }] }] })), "INVALID_INPUT", "a trend line needs two points");

    const moved = sc<{ version: number }>(await tool(full, "drawing_update", { instrument_id: instrument, base_version: 1,
      drawing_id: levelId, points: [{ time: 1765065600, price: 101000 }], color: "#ff0000" }));
    assert.equal(moved.version, 2);
    // A person edits in the browser meanwhile: the AI's next write at version 2 is refused, theirs kept.
    const human = (await call(ada.cookie, "GET", `/api/chart-state/drawings/${instrument}`)).json() as { drawings: Record<string, unknown>[] };
    const humanDrawings = [...human.drawings, { id: "mine", tool: "vline", points: [{ time: 5, price: 5 }], style: { color: "#111111", width: 1 }, locked: true }];
    assert.equal((await call(ada.cookie, "PUT", `/api/chart-state/drawings/${instrument}`, { drawings: humanDrawings, baseVersion: 2 })).statusCode, 200);
    assert.equal(errorCode(await tool(full, "drawing_delete", { instrument_id: instrument, base_version: 2, drawing_ids: [lineId] })), "STALE_REVISION");
    assert.equal(errorCode(await tool(full, "change_undo", { change_set_id: created.change_set_id })), "STALE_REVISION", "undo never clobbers a newer edit");
    assert.equal(errorCode(await tool(full, "drawing_delete", { instrument_id: instrument, base_version: 3, drawing_ids: ["mine"] })),
      "UNSUPPORTED_CAPABILITY", "a locked drawing is left alone");
    const deleted = sc<{ version: number; change_set_id: string }>(await tool(full, "drawing_delete",
      { instrument_id: instrument, base_version: 3, drawing_ids: [lineId] }));
    assert.equal(deleted.version, 4);
    assert.equal(sc<{ version: number }>(await tool(full, "change_undo", { change_set_id: deleted.change_set_id })).version, 5);
    const after = (await call(ada.cookie, "GET", `/api/chart-state/drawings/${instrument}`)).json() as { drawings: { id: string }[] };
    assert.deepEqual(after.drawings.map((d) => d.id), [lineId, levelId, "mine"], "undo restored the deleted line");

    // Bob's chart on the same instrument is his own: untouched, and his ids are not Ada's.
    const bobs = (await call(bob.cookie, "GET", `/api/chart-state/drawings/${instrument}`)).json() as { version: number; drawings: { id: string }[] };
    assert.deepEqual([bobs.version, bobs.drawings.map((d) => d.id)], [1, ["bob"]]);
    assert.equal(errorCode(await tool(full, "drawing_delete", { instrument_id: instrument, base_version: 5, drawing_ids: ["bob"] })), "NOT_FOUND");
    assert.equal(errorCode(await tool(bobFull, "drawing_update", { instrument_id: instrument, base_version: 1, drawing_id: lineId, color: "#000000" })), "NOT_FOUND");

    const d = await doomed();
    beforeWrite = { route: "PUT /api/chart-state/drawings/:symbol", action: d.revoke };
    assert.equal(errorCode(await tool(d.client, "drawing_create", { instrument_id: instrument, base_version: 5,
      drawings: [{ tool: "hline", points: [{ time: 1, price: 1 }] }] })), "PERMISSION_DENIED");
    assert.equal(((await call(ada.cookie, "GET", `/api/chart-state/drawings/${instrument}`)).json() as { version: number }).version, 5, "nothing written");
  });

  await t.test("saved layouts: rename and switch symbol/timeframe at a revision", async () => {
    const make = async (who: Who, name: string) => (await call(who.cookie, "POST", "/api/layouts",
      { name, symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" })).json() as { id: string; revision: string };
    const mine = await make(ada, "Ada swing");
    const bobs = await make(bob, "Bob swing");
    const listed = sc<{ layouts: { layout_id: string; revision: string }[] }>(await tool(full, "chart_list_layouts"));
    assert.equal(listed.layouts.find((l) => l.layout_id === mine.id)?.revision, "1");
    const changed = sc<{ symbol: string; timeframe: string; name: string; revision: string; note: string }>(await tool(full, "layout_update",
      { layout_id: mine.id, base_revision: "1", symbol: "ETHUSDT", timeframe: "4h", name: "Ada ETH" }));
    assert.deepEqual([changed.timeframe, changed.name, changed.revision], ["4h", "Ada ETH", "2"]);
    assert.match(changed.symbol, /ETH/);
    assert.match(changed.note, /autosave/);
    assert.equal(errorCode(await tool(full, "layout_update", { layout_id: mine.id, base_revision: "1", timeframe: "1d" })), "STALE_REVISION");
    // A browser save moves the revision on, so the AI cannot overwrite it.
    assert.equal((await call(ada.cookie, "PATCH", `/api/layouts/${mine.id}`, { timeframe: "15m" })).statusCode, 200);
    assert.equal(errorCode(await tool(full, "layout_update", { layout_id: mine.id, base_revision: "2", timeframe: "1d" })), "STALE_REVISION");
    assert.equal(((await call(ada.cookie, "GET", `/api/layouts/${mine.id}`)).json() as { timeframe: string }).timeframe, "15m");
    assert.equal(errorCode(await tool(full, "layout_update", { layout_id: bobs.id, base_revision: "1", name: "pwned" })), "NOT_FOUND");
    assert.equal(((await call(bob.cookie, "GET", `/api/layouts/${bobs.id}`)).json() as { name: string }).name, "Bob swing");
    // Only name, symbol and timeframe: a token cannot rewrite the strategy or workspace.
    const direct = await call(null, "PATCH", `/api/layouts/${mine.id}`, { baseRevision: "3", strategyKey: "x" },
      { authorization: `Bearer ${adaFull.token}` });
    assert.equal(direct.statusCode, 400, direct.body);
    const d = await doomed();
    beforeWrite = { route: "PATCH /api/layouts/:id", action: d.revoke };
    assert.equal(errorCode(await tool(d.client, "layout_update", { layout_id: mine.id, base_revision: "3", name: "late" })), "PERMISSION_DENIED");
    assert.equal(((await call(ada.cookie, "GET", `/api/layouts/${mine.id}`)).json() as { name: string; revision: string }).revision, "3");
  });

  await t.test("watchlists: create (never replace), rename, add and remove at a revision", async () => {
    const bobs = (await call(bob.cookie, "POST", "/api/watchlists", { name: "Bob list", symbols: ["BTCUSDT"] })).json() as { id: string };
    assert.equal((await call(ada.cookie, "POST", "/api/watchlists", { name: "Majors", symbols: ["BTCUSDT"] })).statusCode, 201);
    assert.equal(errorCode(await tool(full, "watchlist_create", { name: "majors", instruments: ["SOLUSDT"] })), "CONFLICT");
    const lists = (await call(ada.cookie, "GET", "/api/watchlists")).json() as { id: string; name: string; symbols: string[]; revision: string }[];
    const majors = lists.find((w) => w.name === "Majors")!;
    assert.deepEqual([majors.symbols.length, majors.revision], [1, "1"], "the existing list is untouched");
    const made = sc<{ watchlist_id: string; revision: string; instruments: string[] }>(await tool(full, "watchlist_create",
      { name: "AI picks", instruments: ["ETHUSDT"] }));
    assert.equal(made.instruments.length, 1);
    const updated = sc<{ name: string; instruments: string[]; revision: string }>(await tool(full, "watchlist_update", {
      watchlist_id: made.watchlist_id, base_revision: made.revision, name: "AI picks 2", add: ["SOLUSDT"], remove: [made.instruments[0]],
    }));
    assert.equal(updated.name, "AI picks 2");
    assert.equal(updated.instruments.length, 1);
    assert.match(updated.instruments[0]!, /SOL/);
    assert.equal(errorCode(await tool(full, "watchlist_update", { watchlist_id: made.watchlist_id, base_revision: made.revision,
      add: ["XRPUSDT"] })), "STALE_REVISION");
    assert.equal(errorCode(await tool(full, "watchlist_update", { watchlist_id: made.watchlist_id, base_revision: updated.revision,
      name: "Majors" })), "CONFLICT");
    assert.equal(errorCode(await tool(full, "watchlist_update", { watchlist_id: bobs.id, base_revision: "1", add: ["XRPUSDT"] })), "NOT_FOUND");
    const direct = await call(null, "PATCH", `/api/watchlists/${bobs.id}`, { baseRevision: "1", symbols: [] },
      { authorization: `Bearer ${adaFull.token}` });
    assert.equal(direct.statusCode, 404, "Bob's id through the route itself");
    assert.equal(((await call(bob.cookie, "GET", "/api/watchlists")).json() as { symbols: string[] }[])[0]!.symbols.length, 1);
    const d = await doomed();
    beforeWrite = { route: "POST /api/watchlists", action: d.revoke };
    assert.equal(errorCode(await tool(d.client, "watchlist_create", { name: "Late list" })), "PERMISSION_DENIED");
    assert.ok(!((await call(ada.cookie, "GET", "/api/watchlists")).json() as { name: string }[]).some((w) => w.name === "Late list"));
  });

  await t.test("alerts: create with the dialog's validation, change and delete at a revision", async () => {
    const price = { conditionKind: "price", priceDirection: "cross_up", targetPrice: 70000 };
    const bobs = (await call(bob.cookie, "POST", "/api/ma-alerts", { symbol: "BTCUSDT", timeframe: "1h", ...price, note: "Bob" })).json() as { id: string; revision: string };
    const made = sc<{ alert_id: string; revision: string; condition: string }>(await tool(full, "alert_create",
      { symbol: "BTCUSDT", timeframe: "1h", condition: price, note: "From the AI", enabled: false }));
    assert.deepEqual([made.condition, made.revision], ["price", "1"]);
    assert.equal(errorCode(await tool(full, "alert_create", { symbol: "BTCUSDT", timeframe: "1h", condition: price })), "CONFLICT",
      "an identical alert is never re-armed");
    assert.equal(errorCode(await tool(full, "alert_create", { symbol: "BTCUSDT", timeframe: "45m", condition: price })), "INVALID_INPUT");
    assert.equal(errorCode(await tool(full, "alert_create", { symbol: "BTCUSDT", timeframe: "1h",
      condition: { conditionKind: "price", priceDirection: "sideways", targetPrice: 1 } })), "INVALID_INPUT");
    const listed = sc<{ alerts: { alert_id: string; revision: string }[] }>(await tool(full, "alert_list"));
    assert.equal(listed.alerts.find((a) => a.alert_id === made.alert_id)?.revision, "1");
    const changed = sc<{ revision: string; enabled: boolean }>(await tool(full, "alert_update",
      { alert_id: made.alert_id, base_revision: "1", changes: { targetPrice: 71000, enabled: true } }));
    assert.deepEqual([changed.revision, changed.enabled], ["2", true]);
    assert.equal(errorCode(await tool(full, "alert_update", { alert_id: made.alert_id, base_revision: "1", changes: { enabled: false } })), "STALE_REVISION");
    assert.equal(errorCode(await tool(full, "alert_update", { alert_id: made.alert_id, base_revision: "2",
      changes: { conditionKind: "ma" } })), "INVALID_INPUT", "an alert's type cannot change");
    // The browser pauses it: the AI's delete at revision 2 is refused.
    assert.equal((await call(ada.cookie, "PATCH", `/api/ma-alerts/${made.alert_id}`, { enabled: false })).statusCode, 200);
    assert.equal(errorCode(await tool(full, "alert_delete", { alert_id: made.alert_id, base_revision: "2" })), "STALE_REVISION");
    assert.equal((await call(ada.cookie, "GET", "/api/ma-alerts")).json().length, 1);
    for (const r of [await tool(full, "alert_update", { alert_id: bobs.id, base_revision: "1", changes: { enabled: false } }),
      await tool(full, "alert_delete", { alert_id: bobs.id, base_revision: "1" })]) assert.equal(errorCode(r), "NOT_FOUND");
    assert.equal(((await call(bob.cookie, "GET", "/api/ma-alerts")).json() as { enabled: boolean }[])[0]!.enabled, true);
    const d = await doomed();
    beforeWrite = { route: "DELETE /api/ma-alerts/:id", action: d.revoke };
    assert.equal(errorCode(await tool(d.client, "alert_delete", { alert_id: made.alert_id, base_revision: "3" })), "PERMISSION_DENIED");
    assert.equal((await call(ada.cookie, "GET", "/api/ma-alerts")).json().length, 1, "nothing deleted");
    assert.deepEqual(sc(await tool(full, "alert_delete", { alert_id: made.alert_id, base_revision: "3" })), { deleted: true, alert_id: made.alert_id });
    assert.equal((await call(ada.cookie, "GET", "/api/ma-alerts")).json().length, 0);
    const d2 = await doomed();
    beforeWrite = { route: "POST /api/ma-alerts", action: d2.revoke };
    assert.equal(errorCode(await tool(d2.client, "alert_create", { symbol: "ETHUSDT", timeframe: "1h", condition: price })), "PERMISSION_DENIED");
    assert.equal((await call(ada.cookie, "GET", "/api/ma-alerts")).json().length, 0, "nothing created");
  });

  const asAda = (method: string, url: string, payload?: object) =>
    call(null, method, url, payload, { authorization: `Bearer ${adaFull.token}` });

  await t.test("review F1: a stale browser save cannot undo an AI change (409 with the current copy)", async () => {
    // Watchlists. The browser tab read revision 1; the AI then adds a symbol.
    const made = (await call(ada.cookie, "POST", "/api/watchlists", { name: "F1 list", symbols: ["BTCUSDT"] })).json() as { id: string; revision: string };
    const held = made.revision;
    const ai = sc<{ revision: string }>(await tool(full, "watchlist_update", { watchlist_id: made.id, base_revision: held, add: ["ETHUSDT"] }));
    const stale = await call(ada.cookie, "PATCH", `/api/watchlists/${made.id}`, { symbols: ["BTCUSDT", "SOLUSDT"], baseRevision: held });
    assert.equal(stale.statusCode, 409, stale.body);
    const refused = stale.json() as { code: string; error: string; current: { revision: string; symbols: string[] } };
    assert.equal(refused.code, "stale_revision");
    assert.match(refused.error, /changed elsewhere/);
    assert.equal(refused.current.revision, ai.revision, "the 409 carries the list as it now is");
    const listNow = async () => ((await call(ada.cookie, "GET", "/api/watchlists")).json() as { id: string; symbols: string[]; revision: string }[])
      .find((w) => w.id === made.id)!;
    let now = await listNow();
    assert.equal(now.symbols.length, 2);
    assert.ok(now.symbols.some((x) => /ETH/.test(x)), "the AI's addition survives the stale tab");
    assert.ok(!now.symbols.some((x) => /SOL/.test(x)));
    // At the current revision the browser save goes through and moves the revision on.
    const fresh = await call(ada.cookie, "PATCH", `/api/watchlists/${made.id}`, { symbols: [...now.symbols, "SOLUSDT"], baseRevision: now.revision });
    assert.equal(fresh.statusCode, 200, fresh.body);
    assert.equal((fresh.json() as { revision: string }).revision, String(Number(now.revision) + 1));
    // Backward compatible: a request without a revision behaves as before; a malformed one is refused.
    assert.equal((await call(ada.cookie, "PATCH", `/api/watchlists/${made.id}`, { name: "F1 renamed" })).statusCode, 200);
    assert.equal((await call(ada.cookie, "PATCH", `/api/watchlists/${made.id}`, { name: "x", baseRevision: "abc" })).statusCode, 400);
    now = await listNow();
    assert.equal(now.symbols.length, 3);

    // Layouts: the same, through layout_update.
    const lay = (await call(ada.cookie, "POST", "/api/layouts",
      { name: "F1 layout", symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" })).json() as { id: string; revision: string };
    const aiLayout = sc<{ revision: string }>(await tool(full, "layout_update", { layout_id: lay.id, base_revision: lay.revision, timeframe: "4h" }));
    const staleLayout = await call(ada.cookie, "PATCH", `/api/layouts/${lay.id}`, { timeframe: "15m", bars: 5000, baseRevision: lay.revision });
    assert.equal(staleLayout.statusCode, 409, staleLayout.body);
    const layoutRefused = staleLayout.json() as { code: string; current: { timeframe: string; revision: string } };
    assert.deepEqual([layoutRefused.code, layoutRefused.current.timeframe, layoutRefused.current.revision], ["stale_revision", "4h", aiLayout.revision]);
    assert.equal(((await call(ada.cookie, "GET", `/api/layouts/${lay.id}`)).json() as { timeframe: string }).timeframe, "4h", "the AI's change survives");
    const freshLayout = await call(ada.cookie, "PATCH", `/api/layouts/${lay.id}`, { timeframe: "15m", baseRevision: aiLayout.revision });
    assert.equal(freshLayout.statusCode, 200, freshLayout.body);
    assert.equal((await call(ada.cookie, "PATCH", `/api/layouts/${lay.id}`, { bars: 3000 })).statusCode, 200, "no revision: as before");
    assert.equal((await call(ada.cookie, "PATCH", `/api/layouts/${lay.id}`, { bars: 3000, baseRevision: "0" })).statusCode, 400);
    // Another account's id stays a 404 with or without a revision.
    assert.equal((await call(bob.cookie, "PATCH", `/api/layouts/${lay.id}`, { bars: 1, baseRevision: "1" })).statusCode, 404);
    assert.equal((await call(bob.cookie, "PATCH", `/api/watchlists/${made.id}`, { name: "x", baseRevision: "1" })).statusCode, 404);
  });

  await t.test("review F3: an AI connection writes only tickers and canonical ids into layouts and watchlists", async () => {
    const bad: unknown[] = ["../../api/admin", "<img src=x onerror=alert(1)>", "A".repeat(5000), "BTC/USDT", "BTCUSDT?x=1",
      "instrument:v1:BINANCE:spot:BTC:USDT:USDT:../../x", 42];
    for (const [i, symbol] of bad.entries()) {
      const res = await asAda("POST", "/api/watchlists", { name: `F3 bad ${i}`, symbols: [symbol] });
      assert.equal(res.statusCode, 400, `${String(symbol).slice(0, 40)}: ${res.body}`);
    }
    assert.ok(!((await call(ada.cookie, "GET", "/api/watchlists")).json() as { name: string }[]).some((w) => w.name.startsWith("F3 bad")));
    const ok = await asAda("POST", "/api/watchlists", { name: "F3 ok", symbols: ["btcusdt", "instrument:v1:COINBASE:spot:BTC:USD:USD:spot"] });
    assert.equal(ok.statusCode, 201, ok.body);
    const list = ok.json() as { id: string; revision: string; symbols: string[] };
    assert.equal(list.symbols.length, 2);
    const lay = (await call(ada.cookie, "POST", "/api/layouts",
      { name: "F3 layout", symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" })).json() as { id: string; revision: string };
    for (const symbol of bad) {
      const w = await asAda("PATCH", `/api/watchlists/${list.id}`, { baseRevision: list.revision, symbols: ["BTCUSDT", symbol] });
      assert.equal(w.statusCode, 400, `${String(symbol).slice(0, 40)}: ${w.body}`);
      const l = await asAda("PATCH", `/api/layouts/${lay.id}`, { baseRevision: lay.revision, symbol });
      assert.equal(l.statusCode, 400, `${String(symbol).slice(0, 40)}: ${l.body}`);
    }
    const good = await asAda("PATCH", `/api/layouts/${lay.id}`, { baseRevision: lay.revision, symbol: "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot" });
    assert.equal(good.statusCode, 200, good.body);
    // The browser's own contract is unchanged.
    assert.equal((await call(ada.cookie, "POST", "/api/watchlists", { name: "F3 browser", symbols: ["BTC/USDT"] })).statusCode, 201);
  });

  await t.test("research: list, start a tiny backtest, poll, cancel; one at a time; owner only", async () => {
    const end = Date.parse("2025-06-01T00:00:00Z");
    const start = (over: Record<string, unknown> = {}) => ({
      strategy_key: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
      start: new Date(end - 30 * 86_400_000).toISOString(), end: new Date(end).toISOString(),
      base_params: { qty_cash: 500, qty_pct_equity: 0 }, varied: [{ key: "rrRatio", values: [2] }], budget: 1, ...over,
    });
    const strategies = sc<{ strategies: { key: string }[] }>(await tool(full, "research_strategies"));
    assert.ok(strategies.strategies.some((s) => s.key === "ma_rr_v9"));
    assert.equal(sc<{ total: number }>(await tool(full, "research_list")).total, 0);
    assert.equal(errorCode(await tool(full, "research_start", start({ varied: [{ key: "noSuchSetting", values: [1] }] }))), "INVALID_INPUT");

    // Revoked between admission and commit: no run, no queued backtests.
    const d = await doomed();
    beforeWrite = { route: "POST /api/optimizer/runs", action: d.revoke };
    assert.equal(errorCode(await tool(d.client, "research_start", start())), "PERMISSION_DENIED");
    assert.equal((await query("SELECT 1 FROM optimization_runs WHERE owner_user_id = $1", [ada.id])).rowCount, 0);

    // R26 verify: a base setting the strategy does not have is ignored by the engine, and said.
    const started = sc<{ run_id: string; status: string; settings_tested: number; warnings?: string[] }>(await tool(full, "research_start",
      start({ base_params: { qty_cash: 500, qty_pct_equity: 0, rrRatoi: 3 } })));
    assert.deepEqual([started.status, started.settings_tested], ["running", 1]);
    assert.deepEqual(started.warnings, ["ignored unknown setting rrRatoi for ma_rr_v9"]);
    assert.equal(errorCode(await tool(full, "research_start", start({ varied: [{ key: "rrRatio", values: [3] }] }))), "QUOTA_EXCEEDED",
      "the website's one running search per account");
    const polled = sc<{ status: string; progress: { total: number; waiting: number } }>(await tool(full, "research_get", { run_id: started.run_id }));
    assert.deepEqual([polled.status, polled.progress.total, polled.progress.waiting], ["running", 1, 1]);
    assert.equal(errorCode(await tool(bobFull, "research_get", { run_id: started.run_id })), "NOT_FOUND");
    assert.equal(errorCode(await tool(bobFull, "research_cancel", { run_id: started.run_id })), "NOT_FOUND");
    const cancelled = sc<{ status: string; stopping: number }>(await tool(full, "research_cancel", { run_id: started.run_id }));
    assert.deepEqual([cancelled.status, cancelled.stopping], ["cancelled", 1]);
    assert.equal(errorCode(await tool(full, "research_cancel", { run_id: started.run_id })), "CONFLICT");
    assert.equal(sc<{ runs: { status: string }[] }>(await tool(full, "research_list")).runs[0]!.status, "cancelled");

    // A connection that may only read results cannot start, and sees only its own account.
    const reader = await createToken(ada, "look", ["research:read"]);
    const res = await call(null, "POST", "/api/optimizer/runs", {}, { authorization: `Bearer ${reader.token}` });
    assert.deepEqual([res.statusCode, (res.json() as { scope: string }).scope], [403, "research:run"]);
    assert.equal(sc<{ total: number }>(await tool(bobFull, "research_list")).total, 0);
  });

  await t.test("review F2: a research queue lock held past the lock timeout is a busy answer, never a 500", async () => {
    const end = Date.parse("2025-06-01T00:00:00Z");
    const body = { strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
      startTime: new Date(end - 30 * 86_400_000).toISOString(), endTime: new Date(end).toISOString(),
      baseParams: { qty_cash: 500, qty_pct_equity: 0 }, varied: [{ key: "rrRatio", values: [2] }], budget: 1 };
    const runsBefore = (await query("SELECT 1 FROM optimization_runs WHERE owner_user_id = $1", [ada.id])).rowCount;
    const holder = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    const held = await holder.connect();
    try {
      await held.query("BEGIN");
      await held.query("SELECT pg_advisory_xact_lock(hashtext('optimizer_runs_queue'))");
      const res = await asAda("POST", "/api/optimizer/runs", body);
      assert.equal(res.statusCode, 429, res.body);
      assert.deepEqual([(res.json() as { code: string }).code, /busy/.test((res.json() as { error: string }).error)], ["busy", true]);
      const viaMcp = await tool(full, "research_start", { strategy_key: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h",
        start: body.startTime, end: body.endTime, base_params: body.baseParams, varied: body.varied, budget: 1 });
      assert.equal(errorCode(viaMcp), "QUOTA_EXCEEDED");
    } finally {
      await held.query("ROLLBACK");
      held.release();
      await holder.end();
    }
    assert.equal((await query("SELECT 1 FROM optimization_runs WHERE owner_user_id = $1", [ada.id])).rowCount, runsBefore, "nothing queued");
  });

  await t.test("research markets: discoverable with research:read; research_start takes canonical spot ids", async () => {
    const markets = (await full.listTools()).tools.find((x) => x.name === "research_markets");
    assert.ok(markets && /canonical/.test(markets.description ?? ""), "research_markets explains what to pass on");
    const end = Date.parse("2025-06-01T00:00:00Z");
    const start = (symbol: string) => ({ strategy_key: "ma_rr_v9", symbol, timeframe: "1h",
      start: new Date(end - 30 * 86_400_000).toISOString(), end: new Date(end).toISOString(),
      base_params: { qty_cash: 500, qty_pct_equity: 0 }, varied: [{ key: "rrRatio", values: [2] }], budget: 1 });
    // A canonical id reaches RESBT-01's own market check, which refuses a perpetual in plain words.
    const perp = await tool(full, "research_start", start("instrument:v1:COINBASE:perpetual:BTC:USD:USD:perpetual"));
    assert.equal(errorCode(perp), "UNSUPPORTED_CAPABILITY", JSON.stringify(perp.structuredContent));
    assert.match(String((perp.structuredContent?.error as { message?: string }).message), /crypto spot/);
    const unknown = await tool(full, "research_start", start("instrument:v1:NOSUCHVENUE:spot:BTC:USD:USD:spot"));
    assert.ok(["NOT_FOUND", "INVALID_INPUT"].includes(String(errorCode(unknown))), JSON.stringify(unknown.structuredContent));
    // Paths and markup never leave the MCP server.
    assert.equal((await tool(full, "research_start", start("../../api/admin"))).isError, true);
    assert.equal((await query("SELECT 1 FROM optimization_runs WHERE owner_user_id = $1 AND status = 'running'", [ada.id])).rowCount, 0);

    /*
     * The whole path on Coinbase, with no network: Coinbase's catalog is a
     * recorded fixture behind the real official-spot adapter (as in
     * backtestMarketsDb), and every other outbound read fails the way an
     * unreachable host fails (Kraken offers nothing), so the one suggestion
     * is Coinbase BTC/USD, which research_start then queues.
     */
    const { providerRegistry } = await import("../src/market/providers");
    const { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } = await import("../src/market/officialSpotAdapters");
    const coinbase = providerRegistry.get("coinbase-spot")!;
    const fixture = createOfficialSpotAdapter(OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === "coinbase-spot")!, {
      list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
      candles: async () => { throw new Error("no candles are read to queue a run"); },
      tickers: async () => [],
    });
    const catalog = coinbase.catalog as { list: unknown; metadata: unknown };
    const real = { list: catalog.list, metadata: catalog.metadata, fetch: globalThis.fetch };
    Object.assign(catalog, { list: fixture.catalog.list, metadata: fixture.catalog.metadata });
    globalThis.fetch = (async () => { throw new TypeError("fetch failed (test: no network)"); }) as typeof fetch;
    try {
      const offered = sc<{ binance: { state: string }; suggestions: { symbol: string; venue: string }[];
        default_market: { symbol: string } | null; fees: Record<string, unknown> }>(await tool(full, "research_markets"));
      const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
      // Binance's reach is probed once and cached for the process (an earlier step may have reached the
      // real host); whatever it is, a host Binance does not serve gets Coinbase as its default.
      assert.ok(["reachable", "refused_here", "unreachable"].includes(offered.binance.state));
      assert.equal(offered.default_market?.symbol ?? null, offered.binance.state === "reachable" ? null : COINBASE);
      assert.deepEqual(offered.suggestions.map((s) => [s.symbol, s.venue]), [[COINBASE, "COINBASE"]]);
      assert.ok(offered.fees.COINBASE, "each venue's default fee is offered");

      const started = sc<{ run_id: string; symbol: string; status: string }>(
        await tool(full, "research_start", start(offered.suggestions[0]!.symbol)));
      assert.equal(started.symbol, COINBASE, JSON.stringify(started));
      const row = (await query<{ symbol: string; owner_user_id: string }>(
        "SELECT symbol, owner_user_id FROM optimization_runs WHERE id = $1", [started.run_id])).rows[0]!;
      assert.deepEqual([row.symbol, row.owner_user_id], [COINBASE, ada.id], "queued on Coinbase, for this account");
      assert.equal(sc<{ status: string }>(await tool(full, "research_cancel", { run_id: started.run_id })).status, "cancelled");
    } finally {
      Object.assign(catalog, { list: real.list, metadata: real.metadata });
      globalThis.fetch = real.fetch;
    }
  });

  await t.test("script_run reaches the run route behind research:run; errors are typed", async () => {
    const r = await tool(full, "script_run", { source: "//@version=5\nindicator(\"x\")\nplot(close +)", instrument: "BTCUSDT", timeframe: "1h" });
    assert.equal(errorCode(r), "INVALID_INPUT");
    assert.ok(((r.structuredContent!.error as { diagnostics: unknown[] }).diagnostics).length > 0);
    assert.equal(errorCode(await tool(full, "script_run", { instrument: "BTCUSDT", timeframe: "1h" })), "INVALID_INPUT");
    const bobScript = (await call(bob.cookie, "POST", "/api/pine", { name: "Bob secret", source: "//@version=5\nindicator(\"B\")\nplot(close)" })).json() as { id: string };
    assert.equal(errorCode(await tool(full, "script_run", { script_id: bobScript.id, instrument: "BTCUSDT", timeframe: "1h" })), "NOT_FOUND");
  });
});
