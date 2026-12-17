/**
 * RES-01 — the Research gateway and the native search are administrator-only,
 * say plainly when the Research service is not running, and relay to the
 * existing controller with only what a recipe allows.
 *
 * Real server, real session gate, real PostgreSQL (own database). The Research
 * controller is a small stand-in on a loopback port that answers the same
 * paths the real one serves and checks the shared token.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_research_gateway`;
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

const RUN = "bt-20261214T120000Z-0123456789ab";
const TREES = [
  { id: "optimizer1y15m", strategy: "ma_rr_v9", timeframe: "15m", kind: "search", status: "current",
    label: "MA + R:R v9 · 15m · one-year search", universe: ["SOLUSDT", "BTCUSDT"],
    configuredDateWindow: { range: { start: "2025-07-20T00:00:00Z", split: "2026-03-11T00:00:00Z", end: "now" } },
    lockedConfig: { initialCapital: 10000, commissionPct: 0.1, slippageTicks: 2 } },
  { id: "optimizer1y5m_ma", strategy: "ma_rr_v9", timeframe: "5m", kind: "search", status: "current",
    label: "MA + R:R v9 · 5m", universe: ["SOLUSDT"] },
  { id: "lean3y15m", strategy: "mtf_lean", timeframe: "15m", kind: "replay", status: "historical",
    label: "replay — not a search", universe: ["SOLUSDT"] },
];

/** The controller stand-in: the paths and token rule the real one has. */
function fakeController(token: string) {
  const calls: { method: string; path: string; body: unknown; token: string | undefined }[] = [];
  let busy = false;
  let state = "created";
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method!, path: req.url!, body, token: req.headers["x-backtester-token"] as string | undefined });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload));
      };
      if (req.headers["x-backtester-token"] !== token) return send(401, { error: "service token required" });
      const p = req.url!;
      if (p === "/api/catalog") return send(200, { trees: TREES });
      if (p === "/api/runs" && req.method === "GET") {
        return send(200, { runs: [{ id: RUN, createdAt: "2026-12-14T12:00:00Z", kind: "search", tree: { id: "optimizer1y15m" }, status: { state } }] });
      }
      if (p === "/api/runs" && req.method === "POST") return send(201, { manifest: { id: RUN } });
      if (p === `/api/runs/${RUN}/start`) {
        if (busy) return send(409, { error: "local compute is already owned by run bt-x; add this run to the queue" });
        state = "running"; return send(200, { state });
      }
      if (p === `/api/runs/${RUN}/queue`) return send(200, { queue: [] });
      if (p === `/api/runs/${RUN}/status`) return send(200, { runId: RUN, state, startedAt: state === "running" ? "2026-12-14T12:00:05Z" : null });
      if (p === `/api/runs/${RUN}/stop`) { state = "stop_requested"; return send(200, { state, stopReason: "stopped-from-platform" }); }
      if (p === `/api/runs/${RUN}/dequeue`) return send(200, {});
      return send(404, { error: "not found" });
    });
  });
  return { server, calls, setBusy: (b: boolean) => { busy = b; }, setState: (s: string) => { state = s; } };
}

test("research gateway: admin only, honest when Research is down, relays recipes", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const { RESEARCH_UNAVAILABLE, noRecipeMessage } = await import("../src/api/routes/researchGateway");
  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash, emailFrom: config.emailFrom,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "research-gateway-test-secret-0000000000000",
    allowSignups: true, adminUsername: "owner", adminPasswordHash: hashPassword("owner password"), emailFrom: "",
  });
  const env = { url: process.env.RESEARCH_CONTROLLER_URL, token: process.env.RESEARCH_CONTROLLER_TOKEN };
  t.after(() => {
    Object.assign(config, previous);
    process.env.RESEARCH_CONTROLLER_URL = env.url; process.env.RESEARCH_CONTROLLER_TOKEN = env.token;
    if (env.url === undefined) delete process.env.RESEARCH_CONTROLLER_URL;
    if (env.token === undefined) delete process.env.RESEARCH_CONTROLLER_TOKEN;
  });

  const app = buildServer(() => ({} as never));
  await app.ready();
  t.after(() => app.close());
  const cookieOf = (setCookie: string | string[] | undefined) => {
    const found = [setCookie ?? []].flat().map((c) => /^srtrend_session=([^;]+)/.exec(c)?.[1]).find(Boolean);
    assert.ok(found, "a session cookie was issued");
    return `srtrend_session=${found}`;
  };
  loginLimiter.reset("127.0.0.1");
  const signed = await app.inject({ method: "POST", url: "/api/auth/signup",
    payload: { email: "standard@example.com", password: "correct horse battery" } });
  assert.equal(signed.statusCode, 201, signed.body);
  const standard = cookieOf(signed.headers["set-cookie"]);
  loginLimiter.reset("127.0.0.1");
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "owner password" } });
  assert.equal(login.statusCode, 200, login.body);
  const admin = cookieOf(login.headers["set-cookie"]);
  const as = (cookie: string, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  await t.test("a standard account is refused every research route", async () => {
    for (const [method, url] of [
      ["GET", "/api/research/optimize/recipes"], ["GET", "/api/research/optimize/runs"],
      ["POST", "/api/research/optimize/runs"], ["POST", `/api/research/optimize/runs/${RUN}/stop`],
      ["GET", "/api/optimizer/trees"], ["GET", "/api/optimizer/leaderboard"],
      ["GET", "/api/backtests/00000000-0000-4000-8000-000000000001/parity"],
    ] as const) {
      const res = await as(standard, method, url, method === "POST" ? {} : undefined);
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
    }
    // RESFIN-01: the Backtest routes are reachable now, but only for the account's own runs.
    const cancel = await as(standard, "POST", "/api/backtests/00000000-0000-4000-8000-000000000001/cancel", {});
    assert.equal(cancel.statusCode, 404, cancel.body);
  });

  await t.test("RES-01: a standard account reaches its OWN settings searches through the real gate", async () => {
    const list = await as(standard, "GET", "/api/optimizer/runs");
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().runs, [], "an account with no searches sees none — nobody else's");
    const strategies = await as(standard, "GET", "/api/optimizer/runs/strategies");
    assert.equal(strategies.statusCode, 200, strategies.body);
    assert.ok(strategies.json().strategies.some((s: { key: string }) => s.key === "ma_rr_v9"));
    const other = await as(standard, "GET", "/api/optimizer/runs/00000000-0000-4000-8000-000000000009");
    assert.equal(other.statusCode, 404);
  });

  await t.test("with the Research service not running, the administrator is told so in words", async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>((r) => closed.close(() => r()));
    process.env.RESEARCH_CONTROLLER_URL = `http://127.0.0.1:${port}`;
    const res = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error, RESEARCH_UNAVAILABLE);
    assert.equal(res.json().code, "research_unavailable");
  });

  const fake = fakeController("shared-secret-for-tests");
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => fake.server.close(() => r())));
  process.env.RESEARCH_CONTROLLER_URL = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;

  await t.test("a wrong token is reported as a configuration problem, not as 'not running'", async () => {
    process.env.RESEARCH_CONTROLLER_TOKEN = "wrong";
    const res = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 503);
    assert.match(res.json().error, /refused this server's token/);
  });

  process.env.RESEARCH_CONTROLLER_TOKEN = "shared-secret-for-tests";

  await t.test("recipes are the search trees per strategy; a strategy with none says so", async () => {
    const res = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 200, res.body);
    const byKey = Object.fromEntries((res.json().strategies as { key: string }[]).map((s) => [s.key, s])) as unknown as
      Record<string, { name: string; recipes: { treeId: string; timeframe: string; effort: Record<string, number>; dates: { end: string } }[]; unavailable?: string }>;
    assert.deepEqual(byKey.ma_rr_v9!.recipes.map((r) => r.timeframe).sort(), ["15m", "5m"]);
    assert.deepEqual(byKey.ma_rr_v9!.recipes[0]!.effort, { quick: 50, standard: 200, thorough: 1000 });
    assert.equal(byKey.ma_rr_v9!.recipes.find((r) => r.treeId === "optimizer1y15m")!.dates.end, "now");
    assert.deepEqual(byKey.mtf_lean!.recipes, [], "a replay tree is not an optimization recipe");
    assert.equal(byKey.msb_st!.unavailable, noRecipeMessage(byKey.msb_st!.name));
    assert.match(byKey.msb_st!.unavailable!, /^Research recipes are not available for .+ yet: no recipe exists\. .*you can still backtest it\.$/);
    assert.ok(fake.calls.every((c) => c.token !== undefined), "the shared token is sent");
  });

  await t.test("Run creates the run with the effort's real budget and starts it; a busy controller queues it", async () => {
    fake.calls.length = 0;
    const res = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().queued, false);
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/api/runs")!;
    assert.deepEqual(create.body, { name: "Optimize ma_rr_v9 15m · quick", tree: "optimizer1y15m", symbols: ["SOLUSDT"], evaluationBudget: 50 });
    assert.ok(fake.calls.some((c) => c.path === `/api/runs/${RUN}/start`));

    fake.setBusy(true); fake.setState("created");
    const queued = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "standard" });
    assert.equal(queued.statusCode, 201, queued.body);
    assert.equal(queued.json().queued, true);
    fake.setBusy(false);
  });

  await t.test("only a search recipe, its own symbols and a named effort are accepted", async () => {
    const replay = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean3y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(replay.statusCode, 422);
    const outside = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["DOGEUSDT"], effort: "quick" });
    assert.equal(outside.statusCode, 422);
    assert.match(outside.json().error, /DOGEUSDT/);
    const effort = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "max" });
    assert.equal(effort.statusCode, 400);
  });

  await t.test("RESFIN-01: a search recipe runs on an exact market id off Binance; a Binance id, a near miss or a replay is refused", async () => {
    fake.calls.length = 0;
    const coinbase = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
    const res = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT", coinbase], effort: "quick" });
    assert.equal(res.statusCode, 201, res.body);
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/api/runs")!;
    assert.deepEqual((create.body as { symbols: string[] }).symbols, ["SOLUSDT", coinbase], "the id is passed exactly; the service checks it");
    for (const bad of ["instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", "instrument:v1:COINBASE:spot:BTC:USD", "instrument:v1:COINBASE:spot:BTC:USD:USD:spot/x"]) {
      const r = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: [bad], effort: "quick" });
      assert.equal(r.statusCode, 400, bad);
    }
    const replay = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean3y15m", symbols: [coinbase], effort: "quick" });
    assert.equal(replay.statusCode, 422, "replay/holdout recipes stay on their Binance candidates");
  });

  await t.test("Stop uses the controller's stop; a queued run leaves the queue", async () => {
    fake.setState("running");
    const res = await as(admin, "POST", `/api/research/optimize/runs/${RUN}/stop`);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().state, "stop_requested");
    fake.setState("created");
    const dq = await as(admin, "POST", `/api/research/optimize/runs/${RUN}/stop`);
    assert.equal(dq.json().stopReason, "removed-from-queue");
    assert.ok(fake.calls.some((c) => c.path === `/api/runs/${RUN}/dequeue`));
  });
});
