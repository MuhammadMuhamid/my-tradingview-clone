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
  const { closePool } = await import("../src/db/pool");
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
    assert.deepEqual(lookNames, ["chart_get", "chart_list_layouts", "market_candles", "market_search", "script_compile",
      "script_get", "script_list", "study_search", "ts_whoami"]);
    const tools = (await edit.listTools()).tools;
    assert.deepEqual(tools.map((x) => x.name).sort(), [...lookNames, "change_undo", "script_save", "study_apply"].sort());
    for (const x of tools) {
      const writes = ["change_undo", "script_save", "study_apply"].includes(x.name);
      assert.equal(x.annotations?.readOnlyHint, !writes, x.name);
      assert.equal(x.annotations?.destructiveHint, writes, x.name);
      assert.ok(JSON.stringify(x.inputSchema).length < 5000, `${x.name} input schema under Codex's 5 kB cap`);
    }
    assert.match(tools.find((x) => x.name === "study_apply")!.description!, /reloaded/);
  });

  await t.test("ts_whoami names the account and the connection", async () => {
    const r = await tool(look, "ts_whoami");
    assert.ok(!r.isError);
    const me = r.structuredContent as { contract: string; account: { id: string }; can_change_charts_and_scripts: boolean };
    assert.deepEqual([me.contract, me.account.id, me.can_change_charts_and_scripts], ["ts-mcp/0", ada.id, false]);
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

  await t.test("script_save undo restores the previous source only if unchanged since", async () => {
    const second = "//@version=5\nindicator(\"EMA 50\", overlay=true)\nplot(ta.ema(close, 50))";
    const r = (await tool(edit, "script_save", { name: "my ema 34", source: second })).structuredContent as
      { script_id: string; created: boolean; change_set_id: string };
    assert.deepEqual([r.script_id, r.created], [scriptId, false], "same script, by name");
    assert.ok(!(await tool(edit, "change_undo", { change_set_id: r.change_set_id })).isError);
    const got = (await tool(edit, "script_get", { script_id: scriptId })).structuredContent as { source: string };
    assert.equal(got.source, EMA);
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
