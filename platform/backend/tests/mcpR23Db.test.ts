/**
 * R23 S6 — the MCP audit's repairs and the new read-only tools, through the
 * official MCP client.
 *
 * Part 1 (no database): the tools against a stub Platform API, for what needs
 * exact control of the Platform's answers — candle alignment and the forming
 * bar, a 24/7 market's "open now", and a client's cancel reaching the
 * Platform read (but never a write).
 *
 * Part 2 (own database): the REAL Platform routes and session gate (Fastify
 * `inject` for the network), two accounts, disposable connections: discovery
 * follows scopes, the new routes refuse a connection without the ability (no
 * existing connection gains one), Stress and research reads are the owner's
 * only (another account's ids are NOT_FOUND), the Shariah tool reads status
 * and can reach no Mode/review route, an expired or revoked connection is
 * refused, invalid arguments never reach the Platform, and no result carries
 * the connection key or a credential-named setting.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { PlatformApi } from "../src/mcp/platformApi";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_r23`;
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
const errorOf = (r: Result) => r.structuredContent?.error as { code?: string; message?: string; remedy?: string } | undefined;

const IDENTITY = {
  account: { id: "a", displayName: "A", role: "user" }, checkedWrites: true,
  connection: { id: "c", name: "t", scopes: ["market:read", "workspace:read", "scripts:read", "research:read"], expiresAt: "2099-01-01" },
};

async function stubClient(api: PlatformApi, identity = IDENTITY) {
  const { buildMcpServer } = await import("../src/mcp/tools");
  const server = buildMcpServer(api, identity);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "ts-test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const H = 3_600_000;

test("market_candles asks for exactly `limit` bars and says whether the newest is still forming", async () => {
  const asked: string[] = [];
  const now = Date.now();
  const forming = Math.floor(now / H) * H;
  const api: PlatformApi = async <T>(_m: string, path: string) => {
    asked.push(path);
    const body = path.startsWith("/api/market/v1/instrument/")
      ? { providerId: "coinbase-spot", providerSymbol: "BTC-USD", instrument: { identity: { canonicalId: COINBASE, venueId: "COINBASE", instrumentType: "spot" },
        sessions: { kind: path.includes("AAPL") ? "exchange" : "continuous", supports24x7: !path.includes("AAPL") } } }
      : { count: 3, stepMs: H, bars: [[forming - 2 * H, 1, 2, 0.5, 1.5, 9], [forming - H, 1.5, 2, 1, 1.8, 9], [forming, 1.8, 1.9, 1.7, 1.85, 1]] };
    return { status: 200, body: body as T, headers: new Headers() };
  };
  const client = await stubClient(api);
  const r = await client.callTool({ name: "market_candles", arguments: { instrument_id: COINBASE, interval: "1h", limit: 3, to: now } }) as Result;
  assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent));
  const candles = new URLSearchParams(asked[1]!.split("?")[1]);
  // Before R23 the route was asked from `to - 2h` and an unaligned `to` gave 2 bars for limit 3.
  assert.equal(Number(candles.get("from")), forming - 2 * H, "starts at the bar that holds `to`, limit-1 bars back");
  const sc = r.structuredContent as { count: number; venue: string; last_bar: { closed: boolean; open_time: string } };
  assert.deepEqual([sc.count, sc.venue, sc.last_bar.closed, sc.last_bar.open_time], [3, "COINBASE", false, new Date(forming).toISOString()]);
  const closed = await client.callTool({ name: "market_candles", arguments: { instrument_id: COINBASE, interval: "1h", limit: 3, to: now, closed_only: true } }) as Result;
  const c = closed.structuredContent as { count: number; last_bar: { closed: boolean }; forming_bar_left_out: boolean };
  assert.deepEqual([c.count, c.last_bar.closed, c.forming_bar_left_out], [2, true, true]);
  // A market with sessions (stocks, FX) is neither re-aligned nor guessed final (review MED): the route's own rule.
  asked.length = 0;
  const stock = await client.callTool({ name: "market_candles", arguments: { instrument_id: "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", interval: "1d", limit: 3, closed_only: true } }) as Result;
  assert.equal(new URLSearchParams(asked[1]!.split("?")[1]).get("from"), null);
  const st = stock.structuredContent as { count: number; last_bar: { closed: unknown }; last_bar_note: string; forming_bar_left_out?: boolean };
  assert.deepEqual([st.count, st.last_bar.closed, st.forming_bar_left_out], [3, null, undefined]);
  assert.match(st.last_bar_note, /sessions/);
  // A non-canonical interval is refused with the spellings to use, before any Platform call.
  asked.length = 0;
  const bad = await client.callTool({ name: "market_candles", arguments: { instrument_id: COINBASE, interval: "60m" } }) as Result;
  assert.equal(errorOf(bad)?.code, "INVALID_INPUT");
  assert.match(errorOf(bad)?.remedy ?? "", /1h.*m is minutes, M is months/);
  assert.deepEqual(asked, []);
  await client.close();
});

test("market_instrument: exact facts, and a 24/7 market is open without a calendar; a closed market says why", async () => {
  const doc = (id: string, sessions: unknown) => ({ providerId: "p", providerSymbol: "X", instrument: {
    identity: { canonicalId: id, venueId: "V", assetClass: "crypto", instrumentType: "spot", baseAsset: "BTC", quoteAsset: "USD" },
    listing: { status: "active", name: "Bitcoin" }, currency: "USD",
    precision: { priceTick: { state: "known", value: 0.01 }, minimumNotional: { state: "unknown", reason: "not published" } },
    derivative: { kind: "none" }, sessions } });
  const api: PlatformApi = async <T>(_m: string, path: string) => {
    if (path.includes("/session/")) {
      return path.includes("STOCK") ? { status: 200, body: { open: false, reason: "weekend", at: 0 } as T, headers: new Headers() }
        : { status: 404, body: { error: "this instrument has no trading-session calendar here" } as T, headers: new Headers() };
    }
    return { status: 200, body: doc(decodeURIComponent(path.split("/").pop()!),
      path.includes("STOCK") ? { kind: "exchange", supports24x7: false } : { kind: "continuous", supports24x7: true }) as T, headers: new Headers() };
  };
  const client = await stubClient(api);
  const crypto = (await client.callTool({ name: "market_instrument", arguments: { instrument_id: COINBASE } }) as Result).structuredContent as
    { open_now: { open: boolean }; precision: { price_tick: number; minimum_notional: unknown }; listing_status: string };
  assert.deepEqual([crypto.open_now.open, crypto.precision.price_tick, crypto.precision.minimum_notional, crypto.listing_status], [true, 0.01, null, "active"]);
  const stock = (await client.callTool({ name: "market_instrument", arguments: { instrument_id: "instrument:v1:STOCK" } }) as Result).structuredContent as
    { open_now: { open: boolean; reason: string } };
  assert.deepEqual([stock.open_now.open, stock.open_now.reason], [false, "weekend"]);
  await client.close();
});

test("a client's cancel abandons the Platform read at once, and never a write half-way", async () => {
  const { platformApi } = await import("../src/mcp/platformApi");
  const seen: { method: string; aborted: () => boolean }[] = [];
  let release: () => void = () => {};
  const hang: typeof fetch = (_input, init) => new Promise((resolve, reject) => {
    const signal = init!.signal!;
    seen.push({ method: init!.method ?? "GET", aborted: () => signal.aborted });
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    release = () => resolve(new Response(JSON.stringify([]), { status: 200 }));
  });
  const client = await stubClient(platformApi("http://platform.test", `tsk_${"a".repeat(43)}`, hang));
  const cancel = new AbortController();
  const pending = client.callTool({ name: "stress_list", arguments: {} }, { signal: cancel.signal });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.length, 1);
  const started = Date.now();
  cancel.abort();
  await assert.rejects(pending);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen[0]!.aborted(), true, "the Platform read was abandoned");
  assert.ok(Date.now() - started < 2_000, "not left to the 20-second timeout");
  release();

  // A write (POST that saves) is not tied to the client's cancel: it runs to the Platform's answer.
  const api = platformApi("http://platform.test", `tsk_${"a".repeat(43)}`, hang);
  const { callSignal } = await import("../src/mcp/platformApi");
  const ac = new AbortController();
  const write = callSignal.run(ac.signal, () => api("POST", "/api/watchlists", { name: "x" }));
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.at(-1)!.method, "POST");
  assert.equal(seen.at(-1)!.aborted(), false, "the write keeps going");
  release();
  assert.equal((await write).status, 200);
  await client.close();
});

test("R23 S6 tools on the real Platform routes", async (t) => {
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
  const stressRepo = await import("../src/repositories/stress");

  after(() => closePool());
  await migrate();

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret,
    allowSignups: config.allowSignups, emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-r23-test-session-secret-0000000000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());
  const PASSWORD = "correct horse battery";
  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...(cookie ? { cookie } : {}), ...headers },
      ...(payload ? { payload } : {}) });
  };
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    const raw = [res.headers["set-cookie"]].flat().filter(Boolean) as string[];
    const value = raw.map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined)!;
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: `srtrend_session=${value}` };
  };
  type Who = { id: string; cookie: string };
  const createToken = async (who: Who, access: "look" | "edit", extra: string[] = []) => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/auth/ai-connections",
      { name: `r23 ${access}`, access, extra, credential: { password: PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { token: string; connection: { id: string; scopes: string[] } };
  };
  const bearer = (token: string, method: string, url: string) => call(null, method, url, method === "GET" ? undefined : {},
    { authorization: `Bearer ${token}` });
  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: url.pathname + url.search,
      headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, String(v));
    return new Response(res.statusCode === 204 || !res.body ? null : res.body, { status: res.statusCode, headers });
  };
  /** Every result this test sees, to check no key or credential-named setting ever leaves. */
  const seen: string[] = [];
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
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as Result & { content?: { text?: string }[] };
    seen.push(JSON.stringify(r));
    return r as Result;
  };
  const sc = <T = Record<string, unknown>>(r: Result) => { assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent)); return r.structuredContent as T; };
  const names = async (c: Client) => (await c.listTools()).tools.map((x) => x.name);

  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");
  const adaLookMade = await createToken(ada, "look");
  const adaLook = await connect(adaLookMade.token);
  const adaEditMade = await createToken(ada, "edit");
  const adaReadMade = await createToken(ada, "look", ["research:read", "shariah:read"]);
  const adaRead = await connect(adaReadMade.token);
  const bobRead = await connect((await createToken(bob, "look", ["research:read"])).token);

  const { rows: [strategy] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
  const stressOf = async (owner: string) => {
    const analysis = await stressRepo.createStressRun({
      strategyId: strategy!.id, configId: null, sourceBacktestId: null, symbol: "BTCUSDT", timeframe: "1h",
      params: { atrLen: 14, ALERT_SECRET: "zzzzzzzzzzzzzzzzzzzz", note: "https://hooks.slack.com/services/T000/B000/XXXXXXXX" },
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "BTCUSDT", benchmarkInterval: "1d",
      discovery: { schemaVersion: "stress-discovery.v2", searched: { startMs: Date.parse("2026-01-01"), endMs: Date.parse("2026-03-01"), bars: 59 },
        benchmark: { symbol: "BTCUSDT", canonicalInstrument: null, interval: "1d", providerId: "binance-spot", feedId: "f" },
        config: { method: "deepest_drawdown", lengthBars: 9, topN: 1, minSeparationBars: 9, manualWindows: [] },
        epistemicNote: "Past windows, not a forecast." } as never,
      windows: [], ownerUserId: owner,
    });
    const windowId = (await query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct, slippage_ticks,
         status, metrics, stress_run_id, owner_user_id)
       VALUES ($1, 'BTCUSDT', '1h', '2026-02-01T00:00:00Z', '2026-02-10T00:00:00Z', '{}', 1000, 0.1, 2, 'done',
         '{"netProfitPct": -3.5, "maxDrawdownPct": 6.1, "totalTrades": 4, "equityCurve": [1,2,3]}', $2, $3) RETURNING id`,
      [strategy!.id, analysis.id, owner])).rows[0]!.id;
    await query("UPDATE stress_runs SET status = 'done', finished_at = now(), windows = $2 WHERE id = $1", [analysis.id, JSON.stringify([
      { rank: 1, startMs: Date.parse("2026-02-01"), endMs: Date.parse("2026-02-10"), bars: 9, benchmarkReturnPct: -20,
        benchmarkDrawdownPct: 25, benchmarkVolatilityPct: 4, selectedBy: { metric: "drawdown", value: 25 }, backtestId: windowId }])]);
    return analysis.id;
  };
  const adaStress = await stressOf(ada.id);
  const bobStress = await stressOf(bob.id);

  await t.test("discovery: each new tool is offered only with the ability it needs", async () => {
    const look = await names(adaLook);
    assert.ok(look.includes("market_instrument"), "exact instrument lookup is market:read");
    for (const n of ["research_limits", "stress_list", "stress_get", "shariah_status"]) assert.ok(!look.includes(n), n);
    const read = await names(adaRead);
    for (const n of ["research_limits", "stress_list", "stress_get", "shariah_status", "research_get"]) assert.ok(read.includes(n), n);
    for (const n of ["research_start", "research_cancel", "script_save", "study_apply", "change_undo"]) assert.ok(!read.includes(n), `${n} is not offered to a read-only connection`);
    const bobNames = await names(bobRead);
    assert.ok(!bobNames.includes("shariah_status"), "shariah:read was not ticked for Bob");
    for (const x of (await adaRead.listTools()).tools.filter((x) => ["market_instrument", "research_limits", "stress_list", "stress_get", "shariah_status"].includes(x.name))) {
      assert.equal(x.annotations?.readOnlyHint, true, x.name);
      assert.equal(x.annotations?.destructiveHint, false, x.name);
      assert.ok(JSON.stringify(x.inputSchema).length < 5000, `${x.name} input schema under Codex's 5 kB cap`);
    }
    const me = sc<{ abilities: string[]; connection: { scopes: string[] } }>(await tool(adaRead, "ts_whoami"));
    assert.ok(me.abilities.includes("read the Shariah status my account applies to markets"));
  });

  await t.test("the new routes refuse a connection without the ability; existing connections gain nothing", async () => {
    for (const made of [adaLookMade, adaEditMade]) {
      for (const [url, scope] of [["/api/optimizer/runs/limits", "research:read"], ["/api/stress/runs", "research:read"],
        [`/api/stress/runs/${adaStress}`, "research:read"], ["/api/shariah/status?symbol=BTCUSDT", "shariah:read"]] as const) {
        const res = await bearer(made.token, "GET", url);
        assert.equal(res.statusCode, 403, `${url}: ${res.body}`);
        assert.deepEqual([res.json().code, res.json().scope], ["scope_missing", scope], url);
      }
    }
    // shariah:read reaches the status read and nothing else in Shariah: no Mode, review, approval or publication.
    for (const [method, url] of [["PUT", "/api/shariah/mode"], ["POST", "/api/shariah/mode"], ["GET", "/api/shariah/mode"],
      ["GET", "/api/shariah/review-pack"], ["GET", "/api/shariah/snapshots"], ["GET", "/api/shariah/universe"],
      ["DELETE", `/api/stress/runs/${adaStress}`], ["POST", `/api/stress/runs/${adaStress}/cancel`], ["POST", "/api/stress/runs"]] as const) {
      const res = await bearer(adaReadMade.token, method, url);
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
      assert.equal(res.json().code, "not_available_to_ai", `${method} ${url}`);
    }
  });

  await t.test("Stress: the owner's analysis with provenance and window results; credential-named settings left out", async () => {
    const list = sc<{ total: number; analyses: { stress_id: string; status: string }[] }>(await tool(adaRead, "stress_list"));
    assert.deepEqual(list.analyses.map((a) => [a.stress_id, a.status]), [[adaStress, "done"]]);
    const got = sc<{ params: Record<string, unknown>; params_left_out: string[]; windows: { status: string; metrics: Record<string, unknown> }[];
      provenance: { searched: { bars: number }; config: { method: string } }; note: string }>(await tool(adaRead, "stress_get", { stress_id: adaStress }));
    assert.deepEqual(got.params, { atrLen: 14 });
    assert.deepEqual(got.params_left_out.sort(), ["ALERT_SECRET", "note"]);
    assert.deepEqual(got.windows.map((w) => [w.status, w.metrics]), [["done", { netProfitPct: -3.5, maxDrawdownPct: 6.1, totalTrades: 4 }]],
      "bounded metrics, never the equity curve");
    assert.deepEqual([got.provenance.searched.bars, got.provenance.config.method], [59, "deepest_drawdown"]);
    assert.match(got.note, /hindsight/, "the route's own caution travels with the result");
  });

  await t.test("foreign ids across tools and jobs are NOT_FOUND, never shown", async () => {
    assert.equal(errorOf(await tool(adaRead, "stress_get", { stress_id: bobStress }))?.code, "NOT_FOUND");
    assert.equal(errorOf(await tool(bobRead, "stress_get", { stress_id: adaStress }))?.code, "NOT_FOUND");
    const bobs = sc<{ analyses: { stress_id: string }[] }>(await tool(bobRead, "stress_list"));
    assert.deepEqual(bobs.analyses.map((a) => a.stress_id), [bobStress]);
    // A window (backtest job) or stress id is not a research run id either.
    assert.equal(errorOf(await tool(bobRead, "research_get", { run_id: adaStress }))?.code, "NOT_FOUND");
  });

  await t.test("research limits are the account's own numbers", async () => {
    const limits = sc<{ limits: Record<string, number> }>(await tool(adaRead, "research_limits")).limits;
    const browser = (await call(ada.cookie, "GET", "/api/optimizer/runs/limits")).json() as { limits: Record<string, number> };
    assert.deepEqual(limits, browser.limits);
  });

  await t.test("Shariah status: the gate's own answer, read only", async () => {
    const r = sc<{ mode: string; statuses: { instrument: string; status: string; buy_allowed: boolean; sell_allowed: boolean; decided_by: string }[] }>(
      await tool(adaRead, "shariah_status", { instruments: ["BTCUSDT", "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"] }));
    const browser = (await call(ada.cookie, "GET", "/api/shariah/status?symbols=BTCUSDT,instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash")).json() as
      { mode: string; statuses: { symbol: string; buyAllowed: boolean; shariah: { effectiveStatus: string } }[] };
    assert.equal(r.mode, browser.mode);
    assert.deepEqual(r.statuses.map((s) => [s.instrument, s.status, s.buy_allowed, s.sell_allowed]),
      browser.statuses.map((s) => [s.symbol, s.shariah.effectiveStatus, s.buyAllowed, true]));
    // Invalid arguments never reach the Platform: a comma would smuggle a 21st symbol; 21 is over the bound.
    const comma = await tool(adaRead, "shariah_status", { instruments: ["BTCUSDT,ETHUSDT"] });
    assert.equal(comma.isError, true);
    const many = await tool(adaRead, "shariah_status", { instruments: Array.from({ length: 21 }, (_, i) => `AAA${i}USDT`) });
    assert.equal(many.isError, true);
    const wrongType = await tool(adaRead, "stress_get", { stress_id: 42 });
    assert.equal(wrongType.isError, true);
  });

  await t.test("drawings: nothing saved yet has no time, not the 1970 placeholder", async () => {
    const d = sc<{ version: number; updated_at: unknown }>(await tool(adaLook, "drawings_list", { instrument_id: "BTCUSDT" }));
    assert.deepEqual([d.version, d.updated_at], [0, null]);
  });

  await t.test("an expired, then a revoked, connection is refused on the new tools", async () => {
    const made = await createToken(ada, "look", ["research:read", "shariah:read"]);
    const c = await connect(made.token);
    assert.equal(sc<{ total: number }>(await tool(c, "stress_list")).total, 1);
    await query("UPDATE ai_tokens SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE id = $1",
      [made.connection.id]);
    for (const [name, args] of [["stress_list", {}], ["shariah_status", { instruments: ["BTCUSDT"] }], ["research_limits", {}]] as const) {
      const r = await tool(c, name, args);
      assert.equal(errorOf(r)?.code, "PERMISSION_DENIED", name);
      assert.match(errorOf(r)?.message ?? "", /expired|revoked/);
    }
    const second = await createToken(ada, "look", ["research:read"]);
    const c2 = await connect(second.token);
    assert.equal((await call(ada.cookie, "DELETE", `/api/auth/ai-connections/${second.connection.id}`)).statusCode, 200);
    assert.equal(errorOf(await tool(c2, "stress_get", { stress_id: adaStress }))?.code, "PERMISSION_DENIED");
  });

  await t.test("no result ever carries a connection key or a credential-named setting", async () => {
    const all = seen.join("\n");
    assert.doesNotMatch(all, /tsk_[A-Za-z0-9_-]{20,}/);
    assert.doesNotMatch(all, /zzzzzzzzzzzzzzzzzzzz|hooks\.slack\.com/);
  });
});
