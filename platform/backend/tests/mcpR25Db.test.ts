/**
 * R25 §6 (P-55) — `analysis_history` (Financials / Network / Ownership /
 * Derivatives histories) over MCP, read-only, plus the R25 MCP review fixes.
 *
 * Part 1 (no database): the tool against a stub Platform API — the catalogue
 * keeps units, extents, freshness and reasons; a window is bounded, aligned,
 * paged and sampled without inventing values; a contract or a non-crypto
 * listing is answered before the Platform is asked; asset_facts lists its
 * panels instead of carrying their values; a 403 names the ability the
 * person must tick (the Profile page's own label).
 *
 * Part 2 (own database): the REAL routes and token gate (Fastify `inject`):
 * the three new reference routes are GET at `market:read` and nothing else;
 * a Look-only connection is offered the tool and gets the Platform's typed
 * refusal; another account's layout stays NOT_FOUND; no key in any result.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { PlatformApi } from "../src/mcp/platformApi";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_mcp_r25`;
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
const errorOf = (r: Result) => r.structuredContent?.error as { code?: string; message?: string; remedy?: string; panels?: string[] } | undefined;
const sc = <T = Record<string, unknown>>(r: Result) => { assert.equal(r.isError, undefined, JSON.stringify(r.structuredContent)); return r.structuredContent as T; };
const ok = <T>(body: unknown) => ({ status: 200, body: body as T, headers: new Headers() });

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

const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const DAY = 86_400_000;
const T0 = Date.UTC(2020, 0, 1);
const d = (i: number) => new Date(T0 + i * DAY).toISOString().slice(0, 10);
/** 2000 days of hashrate (value = day index), and a price that starts 100 days later and has a gap on day 1990. */
const hashrate = Array.from({ length: 2000 }, (_, i) => i);
const price = Array.from({ length: 1900 }, (_, i) => (i === 1890 ? null : 1000 + i));
const NETWORK = {
  contractVersion: "analysis.v1", instrumentId: BTC, identity: { entryId: "BTC", entryName: "Bitcoin" },
  panels: [{ key: "hashrate", title: "Hashrate", description: "Network hashrate.", definition: "Coin Metrics HashRate, TH/s, daily mean.",
    logAllowed: true, scale: "log", defaultRange: "1Y", sources: ["coinmetrics"],
    series: [
      { key: "hashrate", label: "Hashrate", unit: "TH/s", axis: "left", kind: "line", role: "metric", t0: T0, values: hashrate },
      { key: "price", label: "Price", unit: "USD", axis: "right", kind: "line", role: "price", t0: T0 + 100 * DAY, values: price },
    ] }],
  unavailable: [{ key: "difficulty", title: "Mining difficulty", reason: "Coin Metrics' free tier does not include difficulty." }],
  sources: [{ id: "coinmetrics", name: "Coin Metrics", url: "https://coinmetrics.io", attribution: "Source: Coin Metrics Community",
    licence: "CC BY-NC 4.0", fetchedAt: "2026-12-21T05:00:00.000Z", stale: true, note: "showing an older copy: the last refresh failed", error: null }],
};

function stubApi(asked: string[], answers: Record<string, unknown> = {}): PlatformApi {
  return async <T>(_m: string, path: string) => {
    asked.push(path);
    for (const [prefix, body] of Object.entries(answers)) if (path.startsWith(prefix)) return ok<T>(body);
    return ok<T>(NETWORK);
  };
}

test("analysis_history catalogue: every series' unit, extent and latest value; reasons for what cannot be shown; source freshness", async () => {
  const asked: string[] = [];
  const client = await stubClient(stubApi(asked));
  const r = sc<{ asset: { id: string; name: string }; panels: { panel: string; series: { key: string; unit: string; first_day: string; last_day: string;
    days_reported: number; latest: { day: string; value: number } }[]; sources: string[] }[]; unavailable: { key: string; reason: string }[];
    sources: { id: string; fetched_at: string; stale: boolean; note?: string; attribution: string; licence: string }[] }>(
    await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network" } }) as Result);
  assert.deepEqual(asked, [`/api/market/v1/analysis/network/${encodeURIComponent(BTC)}`]);
  assert.deepEqual(r.asset, { id: "BTC", name: "Bitcoin" });
  const [hr, px] = r.panels[0]!.series;
  assert.deepEqual([hr!.unit, hr!.first_day, hr!.last_day, hr!.days_reported, hr!.latest], ["TH/s", d(0), d(1999), 2000, { day: d(1999), value: 1999 }]);
  assert.deepEqual([px!.unit, px!.first_day, px!.last_day, px!.days_reported], ["USD", d(100), d(1999), 1899], "a gap is not counted as a value");
  assert.ok(!("values" in hr!), "the catalogue carries no value arrays");
  assert.deepEqual(r.unavailable, [{ key: "difficulty", title: "Mining difficulty", reason: "Coin Metrics' free tier does not include difficulty." }]);
  assert.deepEqual([r.sources[0]!.fetched_at, r.sources[0]!.stale, r.sources[0]!.licence], ["2026-12-21T05:00:00.000Z", true, "CC BY-NC 4.0"]);
  assert.match(r.sources[0]!.note!, /older copy/);
  await client.close();
});

test("analysis_history window: bounded, aligned on one date column, null outside a series or on a gap, paged back without overlap", async () => {
  const client = await stubClient(stubApi([]));
  type W = { dates: string[]; series: { key: string; unit: string; values: (number | null)[] }[]; window: { from: string; to: string; points: number };
    page: { earlier: { end: string; oldest_day: string } | null }; values_are: string; panel: { definition: string } };
  const call = async (args: Record<string, unknown>) => sc<W>(await client.callTool({ name: "analysis_history",
    arguments: { instrument_id: BTC, family: "network", panel: "hashrate", ...args } }) as Result);
  const w = await call({ days: 30 });
  assert.deepEqual([w.dates.length, w.dates[0], w.dates[29], w.window.to], [30, d(1970), d(1999), d(1999)], "newest 30 days, oldest first");
  assert.deepEqual(w.series[0]!.values, Array.from({ length: 30 }, (_, i) => 1970 + i), "the source's own values");
  assert.equal(w.series[1]!.values[20], null, "the price gap (day 1990) stays null, never zero or interpolated");
  assert.equal(w.series[1]!.values[0], 1000 + 1870);
  assert.equal(w.page.earlier!.end, d(1969));
  assert.match(w.panel.definition, /TH\/s/);
  assert.match(w.values_are, /not zero/);
  const prev = await call({ days: 30, end: w.page.earlier!.end });
  assert.deepEqual([prev.dates[0], prev.dates[29]], [d(1940), d(1969)], "contiguous, no overlap");
  // Early window: the price series has not started → null; the cursor stops at the oldest day.
  const early = await call({ days: 120, end: d(119) });
  assert.deepEqual([early.dates.length, early.series[1]!.values[0], early.series[1]!.values[100], early.page.earlier], [120, null, 1000, null]);
  // Sampling: every 7th day's OWN value, counted back from the newest so it is always included.
  const weekly = await call({ days: 1000, sample_every_days: 7 });
  assert.equal(weekly.dates[weekly.dates.length - 1], d(1999));
  assert.equal(weekly.dates.length, Math.floor(999 / 7) + 1);
  assert.deepEqual(weekly.series[0]!.values.slice(-2), [1992, 1999], "own values, not averages");
  assert.match(weekly.values_are, /not averaged or summed/);
  // An end after the newest day clamps (said), bounds are enforced by the schema, a bad date is refused.
  const clamped = sc<{ window: { to: string; end_note?: string } }>(await client.callTool({ name: "analysis_history",
    arguments: { instrument_id: BTC, family: "network", panel: "hashrate", days: 5, end: "2099-01-01" } }) as Result);
  assert.deepEqual([clamped.window.to, typeof clamped.window.end_note], [d(1999), "string"]);
  for (const args of [{ days: 1001 }, { days: 0 }, { sample_every_days: 32 }, { end: "21-12-2026" }]) {
    assert.equal((await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network", panel: "hashrate", ...args } }) as Result).isError,
      true, JSON.stringify(args));
  }
  assert.equal(errorOf(await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network", panel: "hashrate", end: "2026-13-45" } }) as Result)?.code,
    "INVALID_INPUT");
  // Largest answer: 1000 days of every series, well under the result cap.
  const big = await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network", panel: "hashrate", days: 1000 } }) as Result;
  assert.ok(JSON.stringify(big).length < 100_000);
  await client.close();
});

test("analysis_history: unavailable panel → its reason; unknown panel → the valid keys; contracts and non-crypto listings answered without a Platform call", async () => {
  const asked: string[] = [];
  const client = await stubClient(stubApi(asked));
  const un = await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network", panel: "difficulty" } }) as Result;
  assert.equal(errorOf(un)?.code, "UNSUPPORTED_CAPABILITY");
  assert.match(errorOf(un)!.message!, /free tier does not include difficulty/);
  const nf = await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "network", panel: "nope" } }) as Result;
  assert.deepEqual([errorOf(nf)?.code, errorOf(nf)?.panels], ["NOT_FOUND", ["hashrate"]]);
  asked.length = 0;
  const perp = await client.callTool({ name: "analysis_history", arguments: { instrument_id: "instrument:v1:OKX:perpetual:BTC:USDT:USDT:perpetual", family: "derivatives" } }) as Result;
  assert.equal(errorOf(perp)?.code, "UNSUPPORTED_CAPABILITY");
  assert.match(errorOf(perp)!.remedy!, /analysis_reference section derivatives/);
  const stock = await client.callTool({ name: "analysis_history", arguments: { instrument_id: "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", family: "financials" } }) as Result;
  assert.match(errorOf(stock)!.message!, /stock listing/);
  assert.match(errorOf(stock)!.remedy!, /analysis_reference section financials/);
  const fx = await client.callTool({ name: "analysis_history", arguments: { instrument_id: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:spot", family: "network" } }) as Result;
  assert.match(errorOf(fx)!.message!, /fx_pair listing/);
  assert.equal((await client.callTool({ name: "analysis_history", arguments: { instrument_id: "BTCUSD", family: "network" } }) as Result).isError, true, "never a bare ticker");
  assert.deepEqual(asked, [], "nothing reached the Platform");
  await client.close();
});

test("analysis_history derivatives: each venue's measured funding interval in hours; the never-summed note", async () => {
  const client = await stubClient(stubApi([], { "/api/market/v1/analysis/derivatives/": {
    contractVersion: "analysis.v1", underlying: { entryId: "BTC", entryName: "Bitcoin" },
    panels: [{ key: "funding", title: "Funding rate, annualised", series: [{ key: "funding_okx", label: "OKX · BTC-USDT-SWAP (every 8h)", unit: "%", t0: T0, values: [1, 2] }], sources: ["okx"] }],
    unavailable: [], fundingIntervals: { okx: 8 * 3_600_000, kraken: 3_600_000, gate: null }, sources: [] } }));
  const r = sc<{ funding_interval_hours: Record<string, number | null>; note: string; panels: { series: { unit: string }[] }[] }>(
    await client.callTool({ name: "analysis_history", arguments: { instrument_id: BTC, family: "derivatives" } }) as Result);
  assert.deepEqual(r.funding_interval_hours, { okx: 8, kraken: 1, gate: null });
  assert.match(r.note, /oi_total is the sum of the venues drawn/);
  assert.match(r.note, /never summed into a market total/);
  assert.match(r.note, /Shariah screen excludes derivatives/);
  await client.close();
});

test("analysis_reference asset_facts lists its history panels (no value arrays) and points at analysis_history", async () => {
  const client = await stubClient(stubApi([], { "/api/market/v1/analysis/crypto/": { identity: { entryId: "BTC", entryName: "Bitcoin" }, facts: [], sources: [],
    series: { marketCap: null, tvl: null }, panels: NETWORK.panels, unavailable: NETWORK.unavailable } }));
  const r = sc<{ panels: { panel: string; series: Record<string, unknown>[] }[]; panels_history: string; unavailable: unknown[] }>(
    await client.callTool({ name: "analysis_reference", arguments: { instrument_id: BTC, section: "asset_facts" } }) as Result);
  assert.deepEqual(r.panels.map((p) => p.panel), ["hashrate"]);
  assert.ok(r.panels[0]!.series.every((s) => !("values" in s) && typeof s.unit === "string"));
  assert.match(r.panels_history, /analysis_history family=financials/);
  assert.equal(r.unavailable.length, 1);
  await client.close();
});

test("a 403 names the ability to tick, in the Profile page's own words (not always \"Look and edit my charts\")", async () => {
  const { errorFor, SCOPE_CHOICE, remedyForScope } = await import("../src/mcp/platformApi");
  const { AI_EXTRA_SCOPES, AI_ACCESS_PRESETS, AI_SCOPES } = await import("../src/security/aiTokens");
  for (const [scope, extra] of Object.entries(AI_EXTRA_SCOPES)) assert.equal(SCOPE_CHOICE[scope], extra.label, scope);
  for (const scope of AI_ACCESS_PRESETS.look) assert.equal(SCOPE_CHOICE[scope], "Look only", scope);
  for (const scope of AI_ACCESS_PRESETS.edit.filter((s) => !AI_ACCESS_PRESETS.look.includes(s))) assert.equal(SCOPE_CHOICE[scope], "Look and edit my charts", scope);
  assert.deepEqual(Object.keys(SCOPE_CHOICE).sort(), AI_SCOPES.filter((s) => s !== "compute:device").sort(), "every person-grantable scope has words");
  const e = errorFor(403, { code: "scope_missing", scope: "research:read", error: "x" });
  assert.equal(e.code, "PERMISSION_DENIED");
  assert.match(e.remedy!, /tick "See my research results"/);
  assert.doesNotMatch(e.remedy!, /Look and edit/);
  assert.match(remedyForScope("scripts:write"), /"Look and edit my charts"/);
  assert.match(remedyForScope("unknown:x"), /a connection that has it/);
});

test("R25 MCP on the real Platform routes", async (t) => {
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
  Object.assign(config, { authEnabled: true, sessionSecret: "mcp-r25-test-session-secret-0000000000000000",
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
  const signUp = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    const cookie = `srtrend_session=${[res.headers["set-cookie"]].flat().map((c) => /^srtrend_session=([^;]*)/.exec(String(c))?.[1]).find(Boolean)}`;
    stepUpLimiter.reset((res.json() as { user: { id: string } }).user.id);
    return cookie;
  };
  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({ method: (init?.method ?? "GET") as "GET", url: url.pathname + url.search,
      headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, String(v));
    return new Response(res.statusCode === 204 || !res.body ? null : res.body, { status: res.statusCode, headers });
  };
  const connect = async (cookie: string) => {
    const made = await call(cookie, "POST", "/api/auth/ai-connections", { name: "r25 look", access: "look", credential: { password: PASSWORD } });
    assert.equal(made.statusCode, 201, made.body);
    const { token } = made.json() as { token: string };
    const api = platformApi("http://platform.test", token, injectFetch);
    const identity = (await api<Parameters<typeof buildMcpServer>[1]>("GET", "/api/auth/ai-connections/current")).body;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(api, identity).connect(serverSide);
    const client = new Client({ name: "ts-test", version: "1.0.0" });
    await client.connect(clientSide);
    t.after(() => client.close());
    return { client, token };
  };
  const ada = await signUp("ada25@example.com");
  const bob = await signUp("bob25@example.com");
  const A = await connect(ada);
  const B = await connect(bob);
  const seen: string[] = [];
  const tool = async (who: typeof A, name: string, args: Record<string, unknown>) => {
    const r = await who.client.callTool({ name, arguments: args }) as Result;
    seen.push(JSON.stringify(r));
    return r;
  };

  await t.test("a Look-only connection is offered analysis_history, read-only, with a bounded schema", async () => {
    const x = (await A.client.listTools()).tools.find((tl) => tl.name === "analysis_history");
    assert.ok(x, "offered at market:read");
    assert.deepEqual([x!.annotations?.readOnlyHint, x!.annotations?.destructiveHint], [true, false]);
    assert.ok(JSON.stringify(x!.inputSchema).length < 5000);
    assert.equal(A.client.getServerVersion()?.version, "0.6.0");
  });

  await t.test("the three new routes are GET at market:read and nothing else; reached by a Look token", async () => {
    for (const route of ["/api/market/v1/analysis/network/:canonicalId", "/api/market/v1/analysis/ownership/:canonicalId",
      "/api/market/v1/analysis/derivatives/:canonicalId"]) {
      assert.equal(aiRouteScope("GET", route), "market:read", route);
      for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(aiRouteScope(m, route), undefined, `${m} ${route}`);
    }
    // An unmapped asset is refused by the route itself (no network needed), not by the token gate.
    const doge = encodeURIComponent("instrument:v1:COINBASE:spot:DOGE:USD:USD:spot");
    for (const kind of ["network", "ownership", "derivatives"]) {
      const res = await call(null, "GET", `/api/market/v1/analysis/${kind}/${doge}`, undefined, { authorization: `Bearer ${A.token}` });
      assert.equal(res.statusCode, 422, `${kind}: ${res.body}`);
      assert.equal(res.json().code, "no_verified_identity");
    }
    const post = await call(null, "POST", `/api/market/v1/analysis/network/${doge}`, {}, { authorization: `Bearer ${A.token}` });
    assert.ok([403, 404].includes(post.statusCode), post.body);
  });

  await t.test("the Platform's refusal travels as a typed error with its reason", async () => {
    const r = await tool(A, "analysis_history", { instrument_id: "instrument:v1:COINBASE:spot:DOGE:USD:USD:spot", family: "network" });
    assert.equal(errorOf(r)?.code, "UNSUPPORTED_CAPABILITY");
    assert.match(errorOf(r)!.message!, /No verified asset identity/);
  });

  await t.test("isolation: another account's saved layout is NOT_FOUND through MCP", async () => {
    const lay = await call(ada, "POST", "/api/layouts", { name: "ada private", symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" });
    assert.equal(lay.statusCode, 201, lay.body);
    const id = (lay.json() as { id: string }).id;
    assert.equal(errorOf(await tool(B, "chart_get", { layout_id: id }))?.code, "NOT_FOUND");
    const own = sc<{ layout: { layout_id: string } }>(await tool(A, "chart_get", { layout_id: id }));
    assert.equal(own.layout.layout_id, id);
    const bobLayouts = sc<{ total: number }>(await tool(B, "chart_list_layouts", {}));
    assert.equal(bobLayouts.total, 0);
  });

  await t.test("no result carries a connection key", () => {
    assert.doesNotMatch(seen.join("\n"), /tsk_[A-Za-z0-9_-]{20,}/);
  });
});
