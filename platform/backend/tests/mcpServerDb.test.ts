/**
 * The Trading Scene MCP server (`src/mcp`) through the official MCP client,
 * against the REAL Platform routes and session gate (Fastify `inject` stands in
 * for the network) and a real PostgreSQL: tools/list follows the connection's
 * scopes, errors are typed, the V0 slice (save → apply → read back → undo)
 * works, a stale base version and a human edit made meanwhile are never
 * clobbered, another account's ids are NOT_FOUND, and revocation applies to
 * the next write.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_server`;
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
const EMA = "//@version=5\nindicator(\"EMA 34\", overlay=true)\nplot(ta.ema(close, 34))";

test("the MCP token file must be private", async () => {
  const { readToken } = await import("../src/mcp/main");
  const dir = mkdtempSync(join(tmpdir(), "ts-mcp-"));
  const file = join(dir, "token");
  writeFileSync(file, `tsk_${"a".repeat(43)}\n`);
  chmodSync(file, 0o644);
  assert.throws(() => readToken({ TRADING_SCENE_TOKEN_FILE: file }), /readable by other users/);
  chmodSync(file, 0o600);
  assert.equal(readToken({ TRADING_SCENE_TOKEN_FILE: file }), `tsk_${"a".repeat(43)}`);
  assert.throws(() => readToken({ TRADING_SCENE_TOKEN: "not-a-token" }), (e: Error) => !e.message.includes("not-a-token"));
  assert.throws(() => readToken({}), /No token/);
});

test("the MCP server sends the token only over https, or http to this computer", async () => {
  const { platformUrl } = await import("../src/mcp/main");
  assert.equal(platformUrl({}), "http://127.0.0.1:4000");
  assert.equal(platformUrl({ TRADING_SCENE_URL: "http://localhost:4100/" }), "http://localhost:4100");
  assert.equal(platformUrl({ TRADING_SCENE_URL: "https://trading.example.com" }), "https://trading.example.com");
  assert.throws(() => platformUrl({ TRADING_SCENE_URL: "http://192.168.1.5:4000" }), /https/);
  assert.throws(() => platformUrl({ TRADING_SCENE_URL: "https://u:p@trading.example.com" }), /credentials/);
});

test("Trading Scene MCP server", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool, query } = await import("../src/db/pool");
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
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-server-test-session-secret-0000000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  // Schedule a normal account action after admission but before the write
  // handler. This keeps the ordering deterministic without delays or retries.
  let beforeWrite: { route: string; action: () => Promise<void> } | undefined;
  app.addHook("preHandler", async (req) => {
    if (!req.aiToken || beforeWrite?.route !== `${req.method} ${req.routeOptions.url}`) return;
    const { action } = beforeWrite;
    beforeWrite = undefined;
    await action();
  });

  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) });
  };
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: USER_PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    const raw = [res.headers["set-cookie"]].flat().filter(Boolean) as string[];
    const value = raw.map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined)!;
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: `srtrend_session=${value}` };
  };
  const createToken = async (who: { id: string; cookie: string }, access: "look" | "edit") => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/auth/ai-connections",
      { name: `test ${access}`, access, credential: { password: USER_PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { token: string; connection: { id: string } };
  };

  /** The network, as the real routes: `fetch` answered by `app.inject`. */
  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: url.pathname + url.search,
      headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, String(v));
    return new Response(res.statusCode === 204 || !res.body ? null : res.body, { status: res.statusCode, headers });
  };

  const connect = async (token: string, { legacy = false } = {}) => {
    const api = platformApi("http://platform.test", token, injectFetch);
    const identity = (await api<Parameters<typeof buildMcpServer>[1]>("GET", "/api/auth/ai-connections/current")).body;
    if (legacy) delete identity.checkedWrites;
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

  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");
  const bobScript = (await call(bob.cookie, "POST", "/api/pine", { name: "Bob secret", source: EMA })).json() as { id: string };
  const bobLayout = (await call(bob.cookie, "POST", "/api/layouts",
    { name: "Bob swing", symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" })).json() as { id: string };

  const look = await connect((await createToken(ada, "look")).token);
  const adaEditToken = await createToken(ada, "edit");
  const edit = await connect(adaEditToken.token);

  await t.test("tools/list shows only what the connection may do, with truthful annotations", async () => {
    const lookNames = (await look.listTools()).tools.map((x) => x.name).sort();
    // R24: the chart's instrument views (analysis_*) are market reads, offered with the Look preset.
    // R25: analysis_history (financials/network/ownership/derivatives histories) joins them, same scope.
    // R25 OR-E: analysis_news (the News view) too; compute_status needs research:read, so it is not here.
    assert.deepEqual(lookNames, ["alert_list", "analysis_history", "analysis_news", "analysis_reference", "analysis_seasonality", "analysis_technicals",
      "chart_get", "chart_list_layouts", "drawings_list", "market_candles",
      "market_instrument", "market_search", "script_compile", "script_get", "script_list", "study_search", "ts_health", "ts_whoami", "watchlist_list"]);
    const tools = (await edit.listTools()).tools;
    assert.deepEqual(tools.map((x) => x.name).sort(), [...lookNames, "change_undo", "script_save", "study_apply"].sort());
    for (const x of tools) {
      const writes = ["change_undo", "script_save", "study_apply"].includes(x.name);
      assert.equal(x.annotations?.readOnlyHint, !writes, x.name);
      assert.equal(x.annotations?.destructiveHint, writes, x.name);
      assert.ok(JSON.stringify(x.inputSchema).length < 5000, `${x.name} input schema under Codex's 5 kB cap`);
    }
    assert.match(tools.find((x) => x.name === "study_apply")!.description!, /reloaded/);
    // PINE-MKT: an agent is told where Pine studies compute before it applies one (RESBT-02: strategies off Binance too).
    for (const name of ["study_apply", "study_search"]) {
      assert.match(tools.find((x) => x.name === name)!.description!,
        /Pine indicators run on any instrument the chart can show; strategy\(\) scripts run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX/, name);
      // PINEXS-01: cross-symbol request.security, and its limits.
      assert.match(tools.find((x) => x.name === name)!.description!, /up to 5 other symbols .*never substituted/, name);
    }
  });

  await t.test("ts_whoami names the account and the connection", async () => {
    const r = await tool(look, "ts_whoami");
    assert.ok(!r.isError);
    const me = r.structuredContent as { contract: string; account: { id: string }; can_change_charts_and_scripts: boolean };
    assert.deepEqual([me.contract, me.account.id, me.can_change_charts_and_scripts], ["ts-mcp/0", ada.id, false]);
  });

  await t.test("discovery and health describe available capabilities", async () => {
    const health = await tool(look, "ts_health");
    assert.equal(health.isError, undefined);
    assert.equal(health.structuredContent?.ready, true);
    const found = await tool(look, "study_search", { query: "Bollinger Bands" });
    assert.equal(found.isError, undefined);
    const native = found.structuredContent?.built_in_indicators as { studies: { name: string }[] };
    assert.ok(native.studies.some((study) => /Bollinger Bands/.test(study.name)));
  });

  await t.test("read-only workspace tools return only the account's own saved objects", async () => {
    for (const [who, name] of [[ada, "Ada"], [bob, "Bob"]] as const) {
      assert.ok((await call(who.cookie, "POST", "/api/watchlists", { name, symbols: ["BTCUSDT"] })).statusCode < 300);
      assert.equal((await call(who.cookie, "PUT", "/api/chart-state/drawings/BTCUSDT", {
        drawings: [{ id: name, kind: "hline" }], baseVersion: 0,
      })).statusCode, 200);
      assert.equal((await call(who.cookie, "POST", "/api/ma-alerts", {
        symbol: "BTCUSDT", timeframe: "1h", conditionKind: "price", priceDirection: "cross_up",
        targetPrice: 70000, note: name, enabled: false,
      })).statusCode, 201);
    }
    const own = await tool(look, "watchlist_list");
    assert.deepEqual((own.structuredContent?.watchlists as { name: string }[]).map((row) => row.name), ["Ada"]);
    const drawings = await tool(look, "drawings_list", { instrument_id: "BTCUSDT" });
    assert.deepEqual(drawings.structuredContent?.drawings, [{ id: "Ada", kind: "hline" }]);
    const alerts = await tool(look, "alert_list");
    assert.deepEqual((alerts.structuredContent?.alerts as { note: string }[]).map((row) => row.note), ["Ada"]);
    const enabledOnly = await tool(look, "alert_list", { enabled_only: true });
    assert.equal(enabledOnly.structuredContent?.total, 0, "Ada's only alert is saved disabled");
    const pastEnd = await tool(look, "watchlist_list", { offset: 1 });
    assert.deepEqual([pastEnd.structuredContent?.total, (pastEnd.structuredContent?.watchlists as unknown[]).length], [1, 0]);
  });

  await t.test("a Platform without the checked-write capability offers only reads", async () => {
    const legacy = await connect(adaEditToken.token, { legacy: true });
    assert.deepEqual((await legacy.listTools()).tools.map((x) => x.name).sort(),
      (await look.listTools()).tools.map((x) => x.name).sort());
  });

  await t.test("a compile error is typed INVALID_INPUT with line diagnostics", async () => {
    const bad = await tool(look, "script_compile", { source: "//@version=5\nindicator(\"x\")\nplot(close +)" });
    assert.equal(bad.isError, true);
    assert.equal(errorCode(bad), "INVALID_INPUT");
    const diagnostics = (bad.structuredContent!.error as { diagnostics: { line: number }[] }).diagnostics;
    assert.ok(diagnostics.length > 0 && typeof diagnostics[0]!.line === "number");
    const good = await tool(look, "script_compile", { source: EMA });
    assert.ok(!good.isError);
    assert.equal((good.structuredContent as { kind: string }).kind, "indicator");
  });

  let scriptId = "";
  await t.test("save a private script, apply it to p1, read it back, undo it", async () => {
    const saved = await tool(edit, "script_save", { name: "My EMA 34", source: EMA });
    assert.ok(!saved.isError, JSON.stringify(saved));
    scriptId = (saved.structuredContent as { script_id: string }).script_id;
    assert.equal((saved.structuredContent as { created: boolean }).created, true);

    const before = (await tool(edit, "chart_get", { pane: "p1" })).structuredContent as { pane_studies: { version: number }[] };
    assert.equal(before.pane_studies[0]!.version, 0);
    const applied = await tool(edit, "study_apply", { pane: "p1", base_version: 0,
      operations: [{ op: "add", script_id: scriptId, inputs: { length: 34 } }] });
    assert.ok(!applied.isError, JSON.stringify(applied));
    const a = applied.structuredContent as { version: number; change_set_id: string; added: { instance_id: string }[]; visible_in_browser: string };
    assert.equal(a.version, 1);
    assert.match(a.visible_in_browser, /reloaded/);

    const read = (await tool(edit, "chart_get", { pane: "p1" })).structuredContent as
      { pane_studies: { version: number; studies: { instance_id: string; script_id: string; name: string }[] }[] };
    assert.deepEqual(read.pane_studies[0]!.studies.map((s) => [s.instance_id, s.script_id, s.name]),
      [[a.added[0]!.instance_id, scriptId, "My EMA 34"]]);
    // What the browser will load: the stored item has the shape the chart restores.
    const stored = (await call(ada.cookie, "GET", "/api/chart-state/panes/p1")).json() as { pine: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(stored.pine[0]!).sort(), ["key", "name", "params", "scriptId", "source", "visible"]);
    assert.equal(stored.pine[0]!.source, EMA);

    const stale = await tool(edit, "study_apply", { pane: "p1", base_version: 0,
      operations: [{ op: "remove", instance_id: a.added[0]!.instance_id }] });
    assert.equal(errorCode(stale), "STALE_REVISION");
    assert.equal((stale.structuredContent!.error as { current_version: number }).current_version, 1);

    const undone = await tool(edit, "change_undo", { change_set_id: a.change_set_id });
    assert.ok(!undone.isError, JSON.stringify(undone));
    const after = (await call(ada.cookie, "GET", "/api/chart-state/panes/p1")).json() as { version: number; pine: unknown[] };
    assert.deepEqual([after.version, after.pine.length], [2, 0]);
    assert.equal(errorCode(await tool(edit, "change_undo", { change_set_id: a.change_set_id })), "NOT_FOUND", "only once");
  });

  await t.test("undo never clobbers a newer human edit", async () => {
    const applied = (await tool(edit, "study_apply", { pane: "p1", base_version: 2,
      operations: [{ op: "add", script_id: scriptId }] })).structuredContent as { version: number; change_set_id: string };
    const human = await call(ada.cookie, "PUT", "/api/chart-state/panes/p1", { native: [{ key: "nat_h", defId: "rsi", params: {}, visible: true, styles: {} }],
      baseVersion: applied.version });
    assert.equal(human.statusCode, 200, human.body);
    const r = await tool(edit, "change_undo", { change_set_id: applied.change_set_id });
    assert.equal(errorCode(r), "STALE_REVISION");
    const now = (await call(ada.cookie, "GET", "/api/chart-state/panes/p1")).json() as { pine: unknown[]; native: unknown[] };
    assert.deepEqual([now.pine.length, now.native.length], [1, 1], "both the AI's study and the human's edit remain");
  });

  await t.test("reloading the chart to see a change keeps it undoable (an unchanged write-back keeps the version)", async () => {
    // A pane the chart has already used: both halves have been written once.
    assert.equal((await call(ada.cookie, "PUT", "/api/chart-state/panes/p6", { pine: [], native: [], baseVersion: 0 })).statusCode, 200);
    const applied = (await tool(edit, "study_apply", { pane: "p6", base_version: 1,
      operations: [{ op: "add", script_id: scriptId }] })).structuredContent as { version: number; change_set_id: string };
    assert.equal(applied.version, 2);
    // What the browser does on every load: write back both halves exactly as read.
    const stored = (await call(ada.cookie, "GET", "/api/chart-state/panes/p6")).json() as
      { version: number; pine: unknown[]; native: unknown[] };
    for (const half of [{ native: stored.native }, { pine: stored.pine }, { pine: stored.pine, native: stored.native }]) {
      const echo = await call(ada.cookie, "PUT", "/api/chart-state/panes/p6", { ...half, baseVersion: 2 });
      assert.equal(echo.statusCode, 200, echo.body);
      assert.equal(echo.json().version, 2, "nothing changed, so the version stays");
    }
    // A real change still moves it, and a stale base is still refused.
    assert.equal((await call(ada.cookie, "PUT", "/api/chart-state/panes/p6", { native: [{ key: "nat_x", defId: "rsi", params: {}, visible: true, styles: {} }],
      baseVersion: 1 })).statusCode, 409);
    const undone = await tool(edit, "change_undo", { change_set_id: applied.change_set_id });
    assert.equal(undone.structuredContent?.restored, true, JSON.stringify(undone));
    const after = (await call(ada.cookie, "GET", "/api/chart-state/panes/p6")).json() as { version: number; pine: unknown[] };
    assert.deepEqual([after.version, after.pine.length], [3, 0]);

    // MCPFIX-01: a browser SESSION still holding the pre-undo list cannot write
    // it back. On the version it read before the undo: refused, and the 409 is
    // the current (empty) state. Without a version: a first write, refused
    // because the row exists. Only a write on the current version lands.
    for (const body of [{ pine: stored.pine, baseVersion: 2 }, { pine: stored.pine }]) {
      const back = await call(ada.cookie, "PUT", "/api/chart-state/panes/p6", body);
      assert.equal(back.statusCode, 409, `browser write-back over the undo: ${back.body}`);
      assert.deepEqual([back.json().version, back.json().pine.length], [3, 0]);
    }
    const still = (await call(ada.cookie, "GET", "/api/chart-state/panes/p6")).json() as { version: number; pine: unknown[] };
    assert.deepEqual([still.version, still.pine.length], [3, 0], "the undo stands");
  });

  await t.test("script_save undo restores the previous source only if unchanged since", async () => {
    const second = "//@version=5\nindicator(\"EMA 50\", overlay=true)\nplot(ta.ema(close, 50))";
    const r = (await tool(edit, "script_save", { name: "my ema 34", source: second })).structuredContent as
      { script_id: string; created: boolean; change_set_id: string };
    assert.deepEqual([r.script_id, r.created], [scriptId, false], "same script, by name");
    assert.ok(!(await tool(edit, "change_undo", { change_set_id: r.change_set_id })).isError);
    const got = (await tool(edit, "script_get", { script_id: scriptId })).structuredContent as { source: string };
    assert.equal(got.source, EMA);
  });

  await t.test("undo preserves a browser edit, rename and equal-source save", async () => {
    const edits: [string, { name?: string; source?: string }][] = [
      ["Source edit check", { source: EMA.replaceAll("34", "21") }],
      ["Rename check", { name: "Renamed in the editor" }],
      ["Equal source check", { source: EMA }],
    ];
    for (const [name, patch] of edits) {
      const first = await call(ada.cookie, "POST", "/api/pine", { name, source: EMA.replaceAll("34", "30") });
      assert.equal(first.statusCode, 201);
      const { id } = first.json() as { id: string };
      const save = await tool(edit, "script_save", { name, source: EMA });
      assert.equal(save.isError, undefined);
      const browser = await call(ada.cookie, "PATCH", `/api/pine/${id}`, patch);
      assert.equal(browser.statusCode, 200);
      const undo = await tool(edit, "change_undo", { change_set_id: save.structuredContent!.change_set_id });
      assert.equal(errorCode(undo), "STALE_REVISION");
      const now = await call(ada.cookie, "GET", `/api/pine/${id}`);
      assert.deepEqual(now.json(), browser.json());
    }
  });

  await t.test("undo leaves a recreated script under the same name untouched", async () => {
    const name = "Recreated study";
    const created = await call(ada.cookie, "POST", "/api/pine", { name, source: EMA });
    assert.equal(created.statusCode, 201);
    const { id } = created.json() as { id: string };
    const save = await tool(edit, "script_save", { name, source: EMA.replaceAll("34", "55") });
    assert.equal(save.isError, undefined);
    assert.equal((await call(ada.cookie, "DELETE", `/api/pine/${id}`)).statusCode, 204);
    const recreated = await call(ada.cookie, "POST", "/api/pine", { name, source: EMA });
    assert.equal(recreated.statusCode, 201);
    assert.notEqual(recreated.json().id, id);
    assert.equal(errorCode(await tool(edit, "change_undo", { change_set_id: save.structuredContent!.change_set_id })),
      "STALE_REVISION");
    assert.deepEqual((await call(ada.cookie, "GET", `/api/pine/${recreated.json().id}`)).json(), recreated.json());
  });

  await t.test("concurrent undos restore a script at most once", async () => {
    const name = "Single restore";
    const created = await call(ada.cookie, "POST", "/api/pine", { name, source: EMA });
    assert.equal(created.statusCode, 201);
    const { id, revision } = created.json() as { id: string; revision: string };
    const save = await tool(edit, "script_save", { name, source: EMA.replaceAll("34", "55") });
    assert.equal(save.isError, undefined);
    const args = { change_set_id: save.structuredContent!.change_set_id };
    const undos = await Promise.all([tool(edit, "change_undo", args), tool(edit, "change_undo", args)]);
    assert.equal(undos.filter((r) => r.structuredContent?.restored === true).length, 1);
    assert.ok(undos.some((r) => ["NOT_FOUND", "STALE_REVISION"].includes(errorCode(r) ?? "")));
    const stored = (await call(ada.cookie, "GET", `/api/pine/${id}`)).json();
    assert.deepEqual([stored.source, stored.revision], [EMA, String(BigInt(revision) + 2n)]);
  });

  await t.test("script save preserves a browser create or edit committed before it", async () => {
    for (const editExisting of [false, true]) {
      const name = editExisting ? "Browser edit first" : "Browser create first";
      if (editExisting) assert.equal((await call(ada.cookie, "POST", "/api/pine", { name, source: EMA })).statusCode, 201);
      const browserSource = EMA.replaceAll("34", "40");
      beforeWrite = { route: "POST /api/pine", action: async () => {
        assert.equal((await call(ada.cookie, "POST", "/api/pine", { name, source: browserSource })).statusCode, 201);
      } };
      assert.equal(errorCode(await tool(edit, "script_save", { name, source: EMA })), "STALE_REVISION");
      const scripts = (await call(ada.cookie, "GET", "/api/pine")).json() as { name: string; source: string }[];
      assert.equal(scripts.find((s) => s.name === name)?.source, browserSource);
    }
  });

  await t.test("an admitted pane save respects a committed revocation", async () => {
    const connection = await createToken(ada, "edit");
    const client = await connect(connection.token);
    beforeWrite = { route: "PUT /api/chart-state/panes/:scope", action: async () => {
      assert.equal((await call(ada.cookie, "DELETE", `/api/auth/ai-connections/${connection.connection.id}`)).statusCode, 200);
    } };
    const applied = await tool(client, "study_apply", { pane: "p4", base_version: 0,
      operations: [{ op: "add", script_id: scriptId }] });
    assert.equal(errorCode(applied), "PERMISSION_DENIED");
    assert.equal((await call(ada.cookie, "GET", "/api/chart-state/panes/p4")).json().version, 0);
  });

  await t.test("undo uses live dependent scopes, and a denied undo keeps the change", async () => {
    const connection = await createToken(ada, "edit");
    const client = await connect(connection.token);
    const applied = await tool(client, "study_apply", { pane: "p5", base_version: 0,
      operations: [{ op: "add", script_id: scriptId }] });
    assert.equal(applied.isError, undefined);
    beforeWrite = { route: "PUT /api/chart-state/panes/:scope", action: async () => {
      // Profile only exposes presets in V0; model a persisted scope change.
      await query("UPDATE ai_tokens SET scopes = array_remove(scopes, 'workspace:read') WHERE id = $1",
        [connection.connection.id]);
    } };
    const args = { change_set_id: applied.structuredContent!.change_set_id };
    const denied = await tool(client, "change_undo", args);
    assert.equal(errorCode(denied), "PERMISSION_DENIED");
    assert.equal((denied.structuredContent!.error as { scope: string }).scope, "workspace:read");
    assert.equal((await call(ada.cookie, "GET", "/api/chart-state/panes/p5")).json().version, 1);
    await query("UPDATE ai_tokens SET scopes = array_append(scopes, 'workspace:read') WHERE id = $1", [connection.connection.id]);
    assert.equal((await tool(client, "change_undo", args)).structuredContent?.restored, true);
    assert.equal((await call(ada.cookie, "GET", "/api/chart-state/panes/p5")).json().version, 2);
  });

  await t.test("a script write waiting on an editor transaction rolls back if its connection expires", async () => {
    const name = "Expiry check";
    const browser = await call(ada.cookie, "POST", "/api/pine", { name, source: EMA });
    assert.equal(browser.statusCode, 201);
    const { id } = browser.json() as { id: string };
    const connection = await createToken(ada, "edit");
    const client = await connect(connection.token);
    const editor = await pool.connect();
    let save: Promise<Result> | undefined;
    try {
      await editor.query("BEGIN");
      await editor.query("SELECT id FROM pine_scripts WHERE id = $1 FOR UPDATE", [id]);
      await query("UPDATE ai_tokens SET expires_at = clock_timestamp() + interval '4 seconds' WHERE id = $1",
        [connection.connection.id]);
      save = tool(client, "script_save", { name, source: EMA.replaceAll("34", "55") });
      // Observe the actual mutation waiting on the editor before expiry.
      const state = async () => (await query<{ waiting: boolean; expired: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE 'UPDATE pine_scripts SET source = $4%'
         ) AS waiting, expires_at <= clock_timestamp() AS expired
         FROM ai_tokens WHERE id = $1`, [connection.connection.id])).rows[0]!;
      let observed = await state();
      while (!observed.waiting && !observed.expired) {
        await delay(15);
        observed = await state();
      }
      assert.deepEqual(observed, { waiting: true, expired: false });
      while (!observed.expired) {
        await delay(20);
        observed = await state();
      }
    } finally {
      try { await editor.query("ROLLBACK"); } finally { editor.release(); }
    }
    assert.equal(errorCode(await save!), "PERMISSION_DENIED");
    assert.deepEqual((await call(ada.cookie, "GET", `/api/pine/${id}`)).json(), browser.json());
  });

  await t.test("signing out everywhere ends an admitted script save", async () => {
    const connection = await createToken(bob, "edit");
    const client = await connect(connection.token);
    const name = "Sign-out check";
    beforeWrite = { route: "POST /api/pine", action: async () => {
      assert.equal((await call(bob.cookie, "POST", "/api/auth/logout-all")).statusCode, 200);
    } };
    assert.equal(errorCode(await tool(client, "script_save", { name, source: EMA })), "PERMISSION_DENIED");
    assert.equal((await query("SELECT 1 FROM pine_scripts WHERE user_id = $1 AND name = $2", [bob.id, name])).rowCount, 0);
  });

  await t.test("another account's ids are NOT_FOUND, never applied", async () => {
    assert.equal(errorCode(await tool(edit, "script_get", { script_id: bobScript.id })), "NOT_FOUND");
    assert.equal(errorCode(await tool(edit, "chart_get", { layout_id: bobLayout.id })), "NOT_FOUND");
    const pane = (await call(ada.cookie, "GET", "/api/chart-state/panes/p2")).json() as { version: number };
    assert.equal(errorCode(await tool(edit, "study_apply", { pane: "p2", base_version: pane.version,
      operations: [{ op: "add", script_id: bobScript.id }] })), "NOT_FOUND");
    const listed = (await tool(edit, "script_list")).structuredContent as { scripts: { script_id: string }[] };
    assert.ok(!listed.scripts.some((s) => s.script_id === bobScript.id));
  });

  await t.test("input outside the contract is refused before any call", async () => {
    const r = await tool(edit, "study_apply", { pane: "p99", base_version: 0, operations: [{ op: "add", script_id: scriptId }] });
    assert.equal(r.isError, true);
    const bulk = await tool(edit, "study_apply", { pane: "p1", base_version: 0,
      operations: Array.from({ length: 11 }, () => ({ op: "add", script_id: scriptId })) });
    assert.equal(bulk.isError, true, "more than ten operations at once");
  });

  await t.test("a write after revocation is refused at the Platform", async () => {
    const pane = (await call(ada.cookie, "GET", "/api/chart-state/panes/p3")).json() as { version: number };
    assert.equal((await call(ada.cookie, "DELETE", `/api/auth/ai-connections/${adaEditToken.connection.id}`)).statusCode, 200);
    const r = await tool(edit, "study_apply", { pane: "p3", base_version: pane.version, operations: [{ op: "add", script_id: scriptId }] });
    assert.equal(errorCode(r), "PERMISSION_DENIED");
    const after = (await call(ada.cookie, "GET", "/api/chart-state/panes/p3")).json() as { version: number };
    assert.equal(after.version, pane.version, "nothing written");
  });
});
