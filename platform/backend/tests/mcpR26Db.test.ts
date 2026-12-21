/**
 * R26-D6 — a Pine strategy run started over MCP is a stored Research run.
 *
 * Part 1 (no database): `research_start` takes exactly one of strategy_key /
 * pine_script_id and sends the Platform the same body the website sends
 * (`pineScriptId`, never `strategyKey: "pine"`); a run's summary names its
 * strategy (built-in id, or the Pine script, name and frozen revision).
 *
 * Part 2 (own database): the REAL route — Ada's own Pine strategy() script,
 * started through a "Run research" connection, is stored as Ada's optimization
 * run with that script id and revision, one backtest row per setting carrying
 * the script; research_get/list name it; Bob cannot start, read or cancel it with
 * Ada's script or run id (NOT_FOUND); a Look-only connection is not offered
 * research_start; an indicator() script is refused in words.
 *
 * Part 3 (D-8 where support is real): `recipe_results` reads ONLY this account's
 * kept recipe results — Bob sees none of Ada's, an unkept run is NOT_FOUND, a
 * credential-named input is left out, lists are capped, the route writes
 * nothing, and only GET reaches it with a key (research:read).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { PlatformApi } from "../src/mcp/platformApi";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_r26`;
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

type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };
const errorOf = (r: Result) => r.structuredContent?.error as { code?: string; message?: string } | undefined;
const sc = <T = Record<string, unknown>>(r: Result) => { assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent)); return r.structuredContent as T; };

const SCRIPT_ID = "22222222-2222-4222-8222-222222222222";
const END = Date.parse("2025-06-01T00:00:00Z");
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const args = (over: Record<string, unknown> = {}) => ({
  symbol: COINBASE, timeframe: "1h", start: new Date(END - 30 * 86_400_000).toISOString(), end: new Date(END).toISOString(),
  varied: [{ key: "len", values: [12] }], budget: 1, ...over,
});

test("research_start: exactly one strategy; a Pine script is sent as pineScriptId; the summary names it", async () => {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const api: PlatformApi = async <T>(_m: string, path: string, body?: unknown) => {
    sent.push({ path, body: body as Record<string, unknown> });
    return { status: 201, headers: new Headers(), body: { progress: { total: 1 }, run: {
      id: "33333333-3333-4333-8333-333333333333", strategyId: null, symbol: COINBASE, timeframe: "1h",
      startTime: "2025-05-02T00:00:00.000Z", endTime: "2025-06-01T00:00:00.000Z", varied: [{ key: "len", values: [12] }],
      objectiveText: "net profit", budget: 1, total: 1, status: "running", error: null, createdAt: "2026-12-21T00:00:00Z",
      finishedAt: null, pine: { scriptId: SCRIPT_ID, revision: "3", name: "My SMA cross" } } } as T };
  };
  const { buildMcpServer } = await import("../src/mcp/tools");
  const server = buildMcpServer(api, { account: { id: "a", displayName: "A", role: "user" }, checkedWrites: true,
    connection: { id: "c", name: "t", scopes: ["market:read", "workspace:read", "scripts:read", "research:read", "research:run"], expiresAt: "2099-01-01" } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const c = new Client({ name: "ts-test", version: "1.0.0" });
  await c.connect(clientSide);
  after(() => c.close());

  const neither = await c.callTool({ name: "research_start", arguments: args() }) as Result;
  assert.equal(errorOf(neither)?.code, "INVALID_INPUT");
  const both = await c.callTool({ name: "research_start", arguments: args({ strategy_key: "ma_rr_v9", pine_script_id: SCRIPT_ID }) }) as Result;
  assert.equal(errorOf(both)?.code, "INVALID_INPUT");
  assert.equal(sent.length, 0, "refused before the Platform is asked");

  const started = sc<{ strategy: Record<string, unknown> }>(await c.callTool({ name: "research_start", arguments: args({ pine_script_id: SCRIPT_ID }) }) as Result);
  assert.equal(sent[0]!.path, "/api/optimizer/runs");
  assert.equal(sent[0]!.body.pineScriptId, SCRIPT_ID);
  assert.equal("strategyKey" in sent[0]!.body, false, "never strategyKey with a script (the route refuses both)");
  assert.deepEqual(started.strategy, { kind: "pine", script_id: SCRIPT_ID, name: "My SMA cross", revision: "3" });
});

test("R26-D6 on the real Platform routes: a Pine run over MCP is Ada's stored Research run", async (t) => {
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

  const { providerRegistry } = await import("../src/market/providers");
  const { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } = await import("../src/market/officialSpotAdapters");
  const { INTERVAL_MS } = await import("../src/types/market");

  after(() => closePool());
  await migrate();
  // FIXTURE Coinbase listing (no network): the real adapter shape, with a listing and flat candles, swapped in for this test.
  const providers = (providerRegistry as unknown as { providers: Map<string, unknown> }).providers;
  const real = providers.get("coinbase-spot");
  providers.set("coinbase-spot", createOfficialSpotAdapter(OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === "coinbase-spot")!, {
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows = [];
      for (let ts = Math.ceil(startMs / step) * step; ts <= endMs; ts += step) {
        rows.push({ symbol: providerSymbol, interval, openTime: ts, closeTime: ts + step - 1, open: 100, high: 101, low: 99, close: 100, volume: 1 });
      }
      return rows;
    },
    tickers: async () => [],
  }));
  t.after(() => { providers.set("coinbase-spot", real); });
  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret,
    allowSignups: config.allowSignups, emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-r26-test-session-secret-00000000000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());
  const PASSWORD = "correct horse battery";
  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}) });
  };
  const signUp = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    const cookie = `srtrend_session=${[res.headers["set-cookie"]].flat().map((c) => /^srtrend_session=([^;]*)/.exec(String(c))?.[1]).find(Boolean)}`;
    return { id: (res.json() as { user: { id: string } }).user.id, cookie };
  };
  type Who = Awaited<ReturnType<typeof signUp>>;
  const createToken = async (who: Who, extra: string[] = []) => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/auth/ai-connections", { name: "r26", access: "look", extra, credential: { password: PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { token: string }).token;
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
    const id = (await api<Parameters<typeof buildMcpServer>[1]>("GET", "/api/auth/ai-connections/current")).body;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(api, id).connect(serverSide);
    const client = new Client({ name: "ts-test", version: "1.0.0" });
    await client.connect(clientSide);
    t.after(() => client.close());
    return client;
  };
  const tool = async (c: Client, name: string, a: Record<string, unknown> = {}) => await c.callTool({ name, arguments: a }) as Result;

  const ada = await signUp("ada-r26@example.com");
  const bob = await signUp("bob-r26@example.com");
  const strategySrc = [
    "//@version=5", "strategy(\"R26 SMA cross\", overlay=true)", "len = input.int(10, \"Length\", minval=2)",
    "f = ta.sma(close, len)", "if ta.crossover(close, f)", "    strategy.entry(\"L\", strategy.long)",
    "if ta.crossunder(close, f)", "    strategy.close(\"L\")"].join("\n");
  const saved = await call(ada.cookie, "POST", "/api/pine", { name: "R26 SMA cross", source: strategySrc });
  assert.ok(saved.statusCode < 300, saved.body);
  const script = saved.json() as { id: string; revision: string | number };
  const indicator = (await call(ada.cookie, "POST", "/api/pine", { name: "R26 plot", source: "//@version=5\nindicator(\"P\")\nplot(close)" }))
    .json() as { id: string };

  const adaRun = await connect(await createToken(ada, ["research:run"]));
  const adaLook = await connect(await createToken(ada));
  const bobRun = await connect(await createToken(bob, ["research:run"]));

  await t.test("a Look-only connection is not offered research_start", async () => {
    const names = (await adaLook.listTools()).tools.map((x) => x.name);
    assert.equal(names.includes("research_start"), false);
    assert.equal(names.includes("script_list"), true, "it can still find its scripts");
  });

  await t.test("review F1: a key without scripts:read cannot start or preview a Pine run through the REST route", async () => {
    const key = await createToken(ada, ["research:run"]);
    const { hashAiToken } = await import("../src/security/aiTokens");
    const { rowCount } = await query("UPDATE ai_tokens SET scopes = array_remove(scopes, 'scripts:read') WHERE token_hash = $1", [hashAiToken(key)]);
    assert.equal(rowCount, 1, "a research:run key with scripts:read removed (no preset offers that, the API must still hold)");
    const body = { pineScriptId: script.id, symbol: COINBASE, timeframe: "1h", startTime: args().start, endTime: args().end,
      varied: [{ key: "len", values: [12] }], budget: 1 };
    for (const url of ["/api/optimizer/runs", "/api/optimizer/runs/preview"]) {
      const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${key}` }, payload: body });
      assert.equal(res.statusCode, 403, `${url}: ${res.body}`);
      assert.deepEqual([(res.json() as { code: string }).code, (res.json() as { scope: string }).scope], ["scope_missing", "scripts:read"]);
      assert.ok(!res.body.includes("R26 SMA cross"), "the script's name is not revealed");
    }
    assert.equal((await query("SELECT 1 FROM optimization_runs")).rowCount, 0, "nothing queued");
  });

  await t.test("Bob cannot start a run with Ada's script; an indicator is refused in words", async () => {
    assert.equal(errorOf(await tool(bobRun, "research_start", args({ pine_script_id: script.id })))?.code, "NOT_FOUND");
    const ind = await tool(adaRun, "research_start", args({ pine_script_id: indicator.id }));
    assert.equal(ind.isError, true);
    assert.ok(/strateg/i.test(errorOf(ind)?.message ?? ""), JSON.stringify(ind.structuredContent));
    assert.equal((await query("SELECT 1 FROM optimization_runs")).rowCount, 0, "nothing queued by the refusals");
  });

  await t.test("recipe_results: own kept results only, capped, read only; GET-only at research:read", async () => {
    const { aiRouteScope } = await import("../src/security/aiTokens");
    assert.equal(aiRouteScope("GET", "/api/research/optimize/kept"), "research:read");
    assert.equal(aiRouteScope("GET", "/api/research/optimize/kept/:id"), "research:read");
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(aiRouteScope(m, "/api/research/optimize/kept/:id") ?? null, null, m);
    assert.equal(aiRouteScope("GET", "/api/research/optimize/runs") ?? null, null, "the live runs list (which writes) stays browser-only");

    const ADA_RUN = "bt-20261220T101500Z-aaaaaaaaaaaa"; const ADA_OPEN = "bt-20261220T111500Z-cccccccccccc";
    const BOB_RUN = "bt-20261220T121500Z-bbbbbbbbbbbb";
    for (const [id, who, name] of [[ADA_RUN, ada.id, "Ada search"], [ADA_OPEN, ada.id, "Ada running"], [BOB_RUN, bob.id, "Bob search"]] as const) {
      await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, tree_id, kind, name, symbols, output_scope)
        VALUES ($1, $2, true, 'lean_optimizer15m', 'search', $3, '["BTCUSDT"]', 'run')`, [id, who, name]);
    }
    const search = Array.from({ length: 30 }, (_, i) => ({ symbol: "BTCUSDT", score: 30 - i, metrics: { netPct: 10 - i * 0.1 },
      outOfSample: { netPct: 1 }, full: null, inputs: { fast: i + 2, api_key: "should-not-leave" } }));
    const computedOn = { where: "device", deviceName: "Ada's Mac", engineCheck: "reported by the computer; not re-run here",
      data: "This site did not read or check them." };
    const results = (who: string) => JSON.stringify({ kind: "search", provisional: false, readAt: "2026-12-20T13:00:00.000Z",
      incomplete: null, partial: null, search: who === "ada" ? search : [{ ...search[0], inputs: { fast: 99 } }],
      ...(who === "ada" ? { computedOn } : {}) });
    await query("INSERT INTO research_recipe_results (run_id, owner_user_id, kind, state, results) VALUES ($1, $2, 'search', 'completed', $3)",
      [ADA_RUN, ada.id, results("ada")]);
    await query("INSERT INTO research_recipe_results (run_id, owner_user_id, kind, state, results) VALUES ($1, $2, 'search', 'completed', $3)",
      [BOB_RUN, bob.id, results("bob")]);
    const keptBefore = (await query("SELECT run_id, read_at FROM research_recipe_results ORDER BY run_id")).rows;

    const list = sc<{ total: number; runs: { run_id: string; computed_on_device: boolean; counts: { search: number; folds: number } }[] }>(
      await tool(adaRun, "recipe_results"));
    assert.deepEqual(list.runs.map((r) => r.run_id), [ADA_RUN], "Ada's kept run only: not Bob's, not her unkept one");
    assert.deepEqual([list.runs[0]!.counts.search, list.runs[0]!.counts.folds, list.runs[0]!.computed_on_device], [30, 0, true],
      "counted in SQL (review F3)");
    const one = sc<{ search: { inputs: Record<string, unknown> }[]; truncated: string[]; state: string; computed_on: Record<string, unknown> }>(
      await tool(adaRun, "recipe_results", { run_id: ADA_RUN, max_items: 5 }));
    assert.deepEqual(one.computed_on, computedOn, "review F2: the computer's caveat is carried");
    // Review F4(b): the REST response leaves the credential-named setting out too.
    const rest = await call(ada.cookie, "GET", `/api/research/optimize/kept/${ADA_RUN}`);
    assert.equal(rest.statusCode, 200, rest.body);
    assert.ok(!rest.body.includes("should-not-leave") && !rest.body.includes("api_key"), "no credential-named input over REST");
    assert.equal((rest.json() as { results: { search: { inputs: { fast: number } }[] } }).results.search[1]!.inputs.fast, 3);
    assert.equal(one.search.length, 5);
    assert.deepEqual(one.truncated, ["search"]);
    assert.equal(one.state, "completed");
    assert.equal(one.search[0]!.inputs.fast, 2);
    assert.equal("api_key" in one.search[0]!.inputs, false, "a credential-named input is left out");
    assert.ok(!JSON.stringify(one).includes("should-not-leave"));
    assert.equal(errorOf(await tool(adaRun, "recipe_results", { run_id: BOB_RUN }))?.code, "NOT_FOUND", "Bob's run is not Ada's");
    assert.equal(errorOf(await tool(adaRun, "recipe_results", { run_id: ADA_OPEN }))?.code, "NOT_FOUND", "nothing kept yet");
    assert.deepEqual(sc<{ runs: { run_id: string }[] }>(await tool(bobRun, "recipe_results")).runs.map((r) => r.run_id), [BOB_RUN]);
    const names = (await adaLook.listTools()).tools.map((x) => x.name);
    assert.equal(names.includes("recipe_results"), false, "a Look-only connection is not offered it");
    assert.deepEqual((await query("SELECT run_id, read_at FROM research_recipe_results ORDER BY run_id")).rows, keptBefore, "reads wrote nothing");
  });

  await t.test("Ada's Pine run: stored as her Research run with the script and its frozen revision; named in get/list", async () => {
    const started = sc<{ run_id: string; status: string; settings_tested: number; strategy: Record<string, unknown> }>(
      await tool(adaRun, "research_start", args({ pine_script_id: script.id })));
    assert.deepEqual([started.status, started.settings_tested], ["running", 1]);
    assert.equal(started.strategy.kind, "pine");
    assert.equal(started.strategy.script_id, script.id);
    assert.equal(started.strategy.name, "R26 SMA cross");
    const { rows: [run] } = await query<{ owner_user_id: string; pine_script_id: string; pine_revision: string; pine_source: string }>(
      "SELECT owner_user_id, pine_script_id, pine_revision::text, pine_source FROM optimization_runs WHERE id = $1", [started.run_id]);
    assert.equal(run!.owner_user_id, ada.id);
    assert.equal(run!.pine_script_id, script.id);
    assert.equal(run!.pine_source, strategySrc, "the source is frozen with the run");
    const { rows: settings } = await query<{ pine_script_id: string; params: Record<string, unknown> }>(
      "SELECT pine_script_id, params FROM backtests WHERE optimization_run_id = $1", [started.run_id]);
    assert.equal(settings.length, 1);
    assert.equal(settings[0]!.pine_script_id, script.id);
    assert.equal(settings[0]!.params.len, 12);

    const got = sc<{ strategy: Record<string, unknown> }>(await tool(adaRun, "research_get", { run_id: started.run_id }));
    assert.equal(got.strategy.kind, "pine");
    const listed = sc<{ runs: { run_id: string; strategy: Record<string, unknown> }[] }>(await tool(adaRun, "research_list"));
    assert.equal(listed.runs.find((r) => r.run_id === started.run_id)?.strategy.name, "R26 SMA cross");
    // The browser's own view of the same run says the same.
    const view = (await call(ada.cookie, "GET", `/api/optimizer/runs/${started.run_id}`)).json() as { run: { pine: { scriptId: string } } };
    assert.equal(view.run.pine.scriptId, script.id);

    assert.equal(errorOf(await tool(bobRun, "research_get", { run_id: started.run_id }))?.code, "NOT_FOUND");
    assert.equal(errorOf(await tool(bobRun, "research_cancel", { run_id: started.run_id }))?.code, "NOT_FOUND");
    const cancelled = sc<{ status: string }>(await tool(adaRun, "research_cancel", { run_id: started.run_id }));
    assert.equal(cancelled.status, "cancelled");
  });
});
