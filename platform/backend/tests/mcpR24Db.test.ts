/**
 * R24 gate G — the chart's instrument views over MCP, read-only.
 *
 * Part 1 (no database): the three analysis tools against a stub Platform API,
 * for what needs exact control of the answers — the rated bar is the last
 * CLOSED one, the figures are the browser module's own for the same bars,
 * outputs are bounded, and a section that does not apply is refused. Plus the
 * mirror rule: the MCP's ratings/pivots/seasonality modules ARE the browser's
 * (byte for byte; seasonality differs only in its import path).
 *
 * Part 2 (own database): the REAL routes and session gate (Fastify `inject`):
 * a Look-only connection is offered the tools and reaches the four reference
 * routes at `market:read` (same as candles), no other method on them is
 * reachable, a refusal travels as a typed error with the Platform's reason,
 * and no result carries the connection key.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { PlatformApi } from "../src/mcp/platformApi";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_r24`;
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

const IDENTITY = {
  account: { id: "a", displayName: "A", role: "user" }, checkedWrites: true,
  connection: { id: "c", name: "t", scopes: ["market:read", "workspace:read", "scripts:read"], expiresAt: "2099-01-01" },
};

async function stubClient(api: PlatformApi) {
  const { buildMcpServer } = await import("../src/mcp/tools");
  const server = buildMcpServer(api, IDENTITY);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "ts-test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const H = 3_600_000;
const DAY = 86_400_000;
const ok = <T>(body: unknown) => ({ status: 200, body: body as T, headers: new Headers() });
const instrumentDoc = (id: string, sessions: Record<string, unknown>, equity?: unknown) => ({ providerId: "p", providerSymbol: "X",
  instrument: { identity: { canonicalId: id, venueId: id.split(":")[2], instrumentType: id.split(":")[3], baseAsset: "B", quoteAsset: "Q" },
    sessions, ...(equity ? { equity } : {}) } });

test("the MCP's ratings, pivots and seasonality are the browser's own modules", () => {
  const frontend = join(__dirname, "..", "..", "frontend", "lib");
  const here = join(__dirname, "..", "src", "mcp");
  assert.equal(readFileSync(join(here, "technicalRatings.ts"), "utf8"), readFileSync(join(frontend, "technicals", "ratings.ts"), "utf8"),
    "src/mcp/technicalRatings.ts must equal frontend/lib/technicals/ratings.ts byte for byte");
  assert.equal(readFileSync(join(here, "technicalPivots.ts"), "utf8"), readFileSync(join(frontend, "technicals", "pivots.ts"), "utf8"),
    "src/mcp/technicalPivots.ts must equal frontend/lib/technicals/pivots.ts byte for byte");
  assert.equal(readFileSync(join(here, "seasonality.ts"), "utf8"),
    readFileSync(join(frontend, "analysis", "seasonality.ts"), "utf8").replace('from "@/lib/resolution";', 'from "../data/resolution";'),
    "src/mcp/seasonality.ts must equal frontend/lib/analysis/seasonality.ts except its one import path");
});

test("analysis_technicals rates the last CLOSED bar with the browser's figures, and reads pivots from the auto period", async () => {
  const now = Date.now();
  const forming = Math.floor(now / H) * H;
  // 400 hourly bars ending with the forming one; a gentle wave so every constituent has a value.
  const bars = Array.from({ length: 400 }, (_, i) => {
    const t = forming - (399 - i) * H;
    const c = 100 + 10 * Math.sin(i / 9) + i * 0.05;
    return [t, c - 0.3, c + 1, c - 1, c, 50 + (i % 7)];
  });
  const W = 7 * DAY;
  const weekStart = Math.floor((now - 4 * DAY) / W) * W + 4 * DAY; // any 2 weekly bars, the newest forming
  const weekly = [[weekStart - W, 90, 120, 80, 110, 1], [weekStart, 110, 115, 105, 112, 1]];
  const asked: string[] = [];
  const api: PlatformApi = async <T>(_m: string, path: string) => {
    asked.push(path);
    if (path.startsWith("/api/market/v1/instrument/")) return ok<T>(instrumentDoc(SOL, { kind: "continuous", supports24x7: true }));
    const q = new URLSearchParams(path.split("?")[1]);
    if (q.get("interval") === "1W") return ok<T>({ count: 2, stepMs: W, bars: weekly, closeTimes: [weekStart - 1, weekStart + W - 1] });
    return ok<T>({ count: bars.length, stepMs: H, bars, completeness: { complete: true, missingBars: 0 } });
  };
  const client = await stubClient(api);
  const r = sc<{ bar: { open_time: string; closed: boolean; forming_bar_not_rated?: boolean }; constituents: { id: string; value: number | null; vote: string | null }[];
    summary: { category: string; score: number; total: number }; moving_averages: { total: number }; oscillators: { total: number };
    pivots: { period: string; columns: { method: string; levels: Record<string, number> }[] }; venue: string; disclaimer: string }>(
    await client.callTool({ name: "analysis_technicals", arguments: { instrument_id: SOL, interval: "1h" } }) as Result);
  const candles = new URLSearchParams(asked[1]!.split("?")[1]);
  assert.deepEqual([candles.get("interval"), candles.get("limit"), candles.get("format")], ["1h", "1000", "compact"], "the browser's window");
  assert.deepEqual([new URLSearchParams(asked[2]!.split("?")[1]).get("interval"), new URLSearchParams(asked[2]!.split("?")[1]).get("limit")], ["1W", "12"],
    "1h → weekly pivots, the documented auto period");
  assert.equal(r.bar.open_time, new Date(forming - H).toISOString(), "the forming bar is not the subject");
  assert.deepEqual([r.bar.closed, r.bar.forming_bar_not_rated], [true, true]);
  assert.deepEqual([r.constituents.length, r.moving_averages.total, r.oscillators.total, r.summary.total], [26, 15, 11, 26]);
  // Same bars, same module: the tool's figures are exactly the browser's.
  const { technicalRatings } = await import("../src/mcp/technicalRatings");
  const expanded = bars.map(([t, o, h, l, c, v]) => ({ openTime: t!, open: o!, high: h!, low: l!, close: c!, volume: v!, closeTime: t! + H - 1 }));
  const direct = technicalRatings(expanded, { index: bars.length - 2, confirmed: true });
  assert.equal(r.summary.category, direct.summary.category);
  assert.ok(Math.abs(r.summary.score - direct.summary.score!) < 1e-9);
  assert.deepEqual(r.constituents.map((c) => c.vote), direct.constituents.map((c) => (c.vote === null ? null : ({ 1: "buy", "-1": "sell", 0: "neutral" } as Record<string, string>)[String(c.vote)])));
  assert.equal(r.pivots.period, "Weekly");
  const classic = r.pivots.columns.find((c) => c.method === "Classic")!;
  assert.ok(Math.abs(classic.levels.P! - (120 + 80 + 110) / 3) < 1e-9, "pivots from the previous COMPLETED week");
  assert.match(r.disclaimer, /not a probability, a recommendation/);
  // A preview of the forming bar is explicit.
  const preview = sc<{ bar: { open_time: string; closed: boolean } }>(await client.callTool({ name: "analysis_technicals",
    arguments: { instrument_id: SOL, interval: "1h", forming: true } }) as Result);
  assert.deepEqual([preview.bar.open_time, preview.bar.closed], [new Date(forming).toISOString(), false]);
  // Only exact canonical ids and the view's own timeframes reach the Platform.
  asked.length = 0;
  for (const args of [{ instrument_id: "SOLUSDT", interval: "1h" }, { instrument_id: SOL, interval: "7x" }, { instrument_id: SOL, interval: "60m" }]) {
    assert.equal((await client.callTool({ name: "analysis_technicals", arguments: args }) as Result).isError, true, JSON.stringify(args));
  }
  assert.deepEqual(asked, []);
  await client.close();
});

test("too few bars: groups are withheld, never reweighted", async () => {
  const now = Date.now();
  const bars = Array.from({ length: 60 }, (_, i) => { const t = Math.floor(now / DAY) * DAY - (60 - i) * DAY; return [t, 1, 2, 0.5, 1 + i / 100, 1]; });
  const api: PlatformApi = async <T>(_m: string, path: string) => path.startsWith("/api/market/v1/instrument/")
    ? ok<T>(instrumentDoc(SOL, { kind: "continuous" })) : ok<T>({ count: bars.length, stepMs: DAY, bars, closeTimes: bars.map(([t]) => t! + DAY - 1) });
  const client = await stubClient(api);
  const r = sc<{ summary: { category: unknown; complete: boolean; missing: number } }>(
    await client.callTool({ name: "analysis_technicals", arguments: { instrument_id: SOL, interval: "1d" } }) as Result);
  assert.deepEqual([r.summary.category, r.summary.complete], [null, false]);
  assert.ok(r.summary.missing > 0);
  await client.close();
});

test("analysis_seasonality: the market's own days, split-adjusted stocks, bounded cells; no calendar → refused", async () => {
  const now = Date.now();
  const today = Math.floor(now / DAY) * DAY;
  const bars = Array.from({ length: 800 }, (_, i) => [today - (800 - i) * DAY, 1, 1, 1, 100 + i, 1]);
  const asked: string[] = [];
  const api: PlatformApi = async <T>(_m: string, path: string) => {
    asked.push(path);
    if (path.startsWith("/api/market/v1/instrument/")) {
      const id = decodeURIComponent(path.split("/").pop()!);
      return ok<T>(id === AAPL ? instrumentDoc(AAPL, { kind: "exchange", timezone: "America/New_York" }, { kind: "common" })
        : id.includes("INDEX") ? instrumentDoc(id, { kind: "exchange", timezone: "Europe/London" }) : instrumentDoc(SOL, { kind: "continuous" }));
    }
    return ok<T>({ count: bars.length, stepMs: DAY, bars, closeTimes: bars.map(([t]) => t! + DAY - 1) });
  };
  const client = await stubClient(api);
  const r = sc<{ month_stats: { month: string; complete_months: number }[]; years: unknown[]; months: { year: number }[]; calendar: { time_zone: string } }>(
    await client.callTool({ name: "analysis_seasonality", arguments: { instrument_id: SOL, years: 1 } }) as Result);
  const q = new URLSearchParams(asked[1]!.split("?")[1]);
  assert.deepEqual([q.get("interval"), q.get("limit"), q.get("adjustment")], ["1d", "3700", null]);
  assert.equal(r.month_stats.length, 12);
  assert.equal(r.calendar.time_zone, "UTC");
  assert.equal(r.years.length, 1);
  assert.ok(new Set(r.months.map((m) => m.year)).size === 1, "cells limited to the years asked");
  asked.length = 0;
  await client.callTool({ name: "analysis_seasonality", arguments: { instrument_id: AAPL } });
  assert.equal(new URLSearchParams(asked[1]!.split("?")[1]).get("adjustment"), "split", "a stock's history is split-adjusted, as the view asks");
  const none = await client.callTool({ name: "analysis_seasonality", arguments: { instrument_id: "instrument:v1:LSE:index:INDEX:GBP:GBP:cash" } }) as Result;
  assert.equal(errorOf(none)?.code, "UNSUPPORTED_CAPABILITY");
  await client.close();
});

test("analysis_reference: bounded series and years; spot derivatives go through the VERIFIED asset; contracts read their own", async () => {
  const asked: string[] = [];
  const points = Array.from({ length: 3000 }, (_, i) => [i, i]);
  const api: PlatformApi = async <T>(_m: string, path: string) => {
    asked.push(path);
    if (path.includes("/analysis/crypto/")) return ok<T>({ identity: { entryId: "SOL", entryName: "Solana" }, facts: [], sources: [],
      series: { marketCap: { unit: "USD", source: "CoinGecko", points }, tvl: null } });
    if (path.includes("/analysis/filings/")) return ok<T>({ identity: { name: "Apple Inc." }, overview: { years: Array.from({ length: 15 }, (_, i) => ({ periodEnd: String(i) })) } });
    if (path.startsWith("/api/market/v1/compare")) return ok<T>({ providers: [{ providerId: "okx", instruments: [{ identity: { canonicalId: "instrument:v1:OKX:perpetual:SOL:USD:SOL:perpetual" } }],
      observations: [{ canonicalInstrumentId: "instrument:v1:OKX:perpetual:SOL:USD:SOL:perpetual", funding: { rate: 0.0001 } }] }], errors: [{ providerId: "binance", error: "geo" }] });
    return ok<T>({ instrument: {}, observation: { funding: null } });
  };
  const client = await stubClient(api);
  const facts = sc<{ series: { marketCap: { points: unknown[]; total_points: number }; tvl: null } }>(
    await client.callTool({ name: "analysis_reference", arguments: { instrument_id: SOL, section: "asset_facts" } }) as Result);
  assert.deepEqual([facts.series.marketCap.points.length, facts.series.marketCap.total_points, facts.series.tvl], [400, 3000, null]);
  const fin = sc<{ overview: { years: unknown[] } }>(await client.callTool({ name: "analysis_reference", arguments: { instrument_id: AAPL, section: "financials" } }) as Result);
  assert.equal(fin.overview.years.length, 10);
  asked.length = 0;
  const spot = sc<{ underlying: { id: string }; contracts: { instrument_id: string; observation: unknown }[]; unavailable_providers: unknown[]; note: string }>(
    await client.callTool({ name: "analysis_reference", arguments: { instrument_id: SOL, section: "derivatives" } }) as Result);
  assert.ok(asked[0]!.includes("/analysis/crypto/"), "identity first");
  assert.equal(new URLSearchParams(asked[1]!.split("?")[1]).get("base"), "SOL", "compared on the verified asset, never matched by ticker");
  assert.deepEqual([spot.underlying.id, spot.contracts.length, spot.unavailable_providers], ["SOL", 1, [{ provider: "binance", status: "unavailable" }]]);
  assert.doesNotMatch(JSON.stringify(spot), /geo/, "a provider's raw error text is not passed on");
  assert.match(spot.note, /separate from the spot listing/);
  asked.length = 0;
  await client.callTool({ name: "analysis_reference", arguments: { instrument_id: "instrument:v1:OKX:perpetual:SOL:USD:SOL:perpetual", section: "derivatives" } });
  assert.deepEqual(asked.map((p) => p.split("?")[0]), ["/api/market/v1/derivatives/instrument%3Av1%3AOKX%3Aperpetual%3ASOL%3AUSD%3ASOL%3Aperpetual"]);
  await client.close();
});

test("R24 analysis tools on the real Platform routes", async (t) => {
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
  const { aiRouteScope } = await import("../src/security/aiTokens");

  after(() => closePool());
  await migrate();
  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret,
    allowSignups: config.allowSignups, emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-r24-test-session-secret-0000000000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());
  const PASSWORD = "correct horse battery";
  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...(cookie ? { cookie } : {}), ...headers }, ...(payload ? { payload } : {}) });
  };
  const res0 = await call(null, "POST", "/api/auth/signup", { email: "ada24@example.com", password: PASSWORD });
  assert.equal(res0.statusCode, 201, res0.body);
  const cookie = `srtrend_session=${[res0.headers["set-cookie"]].flat().map((c) => /^srtrend_session=([^;]*)/.exec(String(c))?.[1]).find(Boolean)}`;
  const userId = (res0.json() as { user: { id: string } }).user.id;
  stepUpLimiter.reset(userId);
  const made = await call(cookie, "POST", "/api/auth/ai-connections", { name: "r24 look", access: "look", credential: { password: PASSWORD } });
  assert.equal(made.statusCode, 201, made.body);
  const { token, connection } = made.json() as { token: string; connection: { id: string; scopes: string[] } };
  const bearer = (method: string, url: string) => call(null, method, url, method === "GET" ? undefined : {}, { authorization: `Bearer ${token}` });
  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: url.pathname + url.search,
      headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, String(v));
    return new Response(res.statusCode === 204 || !res.body ? null : res.body, { status: res.statusCode, headers });
  };
  const api = platformApi("http://platform.test", token, injectFetch);
  const identity = (await api<Parameters<typeof buildMcpServer>[1]>("GET", "/api/auth/ai-connections/current")).body;
  const server = buildMcpServer(api, identity);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "ts-test", version: "1.0.0" });
  await client.connect(clientSide);
  t.after(() => client.close());
  const seen: string[] = [];
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }) as Result;
    seen.push(JSON.stringify(r));
    return r;
  };

  await t.test("a Look-only connection is offered the three read-only analysis tools", async () => {
    assert.deepEqual(connection.scopes.sort(), ["market:read", "scripts:read", "workspace:read"]);
    const tools = (await client.listTools()).tools.filter((x) => x.name.startsWith("analysis_"));
    // R25 adds analysis_history (tests/mcpR25Db.test.ts) at the same scope.
    // R25 OR-E adds analysis_news (tests/mcpR25OrEDb.test.ts) at the same scope.
    assert.deepEqual(tools.map((x) => x.name).sort(), ["analysis_history", "analysis_news", "analysis_reference", "analysis_seasonality", "analysis_technicals"]);
    for (const x of tools) {
      assert.equal(x.annotations?.readOnlyHint, true, x.name);
      assert.equal(x.annotations?.destructiveHint, false, x.name);
      assert.ok(JSON.stringify(x.inputSchema).length < 5000, `${x.name} input schema under Codex's 5 kB cap`);
      assert.ok((x.description ?? "").length > 100, `${x.name} says what it is`);
    }
    const me = sc<{ abilities: string[] }>(await tool("ts_whoami", {}));
    assert.ok(me.abilities.some((a) => /instrument analysis/.test(a)));
  });

  await t.test("the four reference routes are GET at market:read, the candles' own scope; nothing else on them", async () => {
    for (const route of ["/api/market/v1/analysis/crypto/:canonicalId", "/api/market/v1/analysis/filings/:canonicalId",
      "/api/market/v1/derivatives/:canonicalId", "/api/market/v1/compare"]) {
      assert.equal(aiRouteScope("GET", route), "market:read", route);
      for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(aiRouteScope(m, route), undefined, `${m} ${route}`);
    }
    // Reached (no network needed: each is refused by the route itself, not by the token gate).
    const fx = encodeURIComponent("instrument:v1:OANDA:fx_pair:EUR:USD:USD:spot");
    for (const url of [`/api/market/v1/analysis/crypto/${fx}`, `/api/market/v1/analysis/filings/${fx}`, "/api/market/v1/compare?base=b%21d"]) {
      const res = await bearer("GET", url);
      assert.ok([400, 404, 422].includes(res.statusCode), `${url}: ${res.statusCode} ${res.body}`);
      assert.notEqual(res.json().code, "scope_missing");
    }
    const post = await bearer("POST", `/api/market/v1/analysis/crypto/${fx}`);
    assert.ok([403, 404].includes(post.statusCode), post.body);
  });

  await t.test("refusals travel as typed errors with the Platform's reason; nothing is guessed", async () => {
    const fx = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:spot";
    const facts = await tool("analysis_reference", { instrument_id: fx, section: "asset_facts" });
    assert.equal(errorOf(facts)?.code, "UNSUPPORTED_CAPABILITY");
    const fin = await tool("analysis_reference", { instrument_id: fx, section: "financials" });
    assert.equal(errorOf(fin)?.code, "UNSUPPORTED_CAPABILITY");
    assert.match(errorOf(fin)?.message ?? "", /U\.S\. stock/);
    const unknown = await tool("analysis_technicals", { instrument_id: "instrument:v1:NOWHERE:spot:XXX:YYY:YYY:spot", interval: "1h" });
    assert.equal(errorOf(unknown)?.code, "NOT_FOUND");
  });

  await t.test("a revoked connection is refused on the analysis tools", async () => {
    assert.equal((await call(cookie, "DELETE", `/api/auth/ai-connections/${connection.id}`)).statusCode, 200);
    const r = await tool("analysis_reference", { instrument_id: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:spot", section: "financials" });
    assert.equal(errorOf(r)?.code, "PERMISSION_DENIED");
  });

  await t.test("no result carries the connection key", () => {
    assert.doesNotMatch(seen.join("\n"), /tsk_[A-Za-z0-9_-]{20,}/);
  });
});
