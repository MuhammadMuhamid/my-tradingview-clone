/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * RES-01 — the Research gateway says plainly when the Research service is not
 * running, and relays to the existing controller with only what a recipe
 * allows.
 *
 * OWNER17:ACCT-A superseded policy: the gateway was administrator-only (a
 * standard account got 403 on every recipe route). Rewritten as: every account
 * lists, reads and stops only its OWN recipe runs (a run the Research app
 * itself started is the installation owner account's); the trees/leaderboards
 * are the installation owner account's — ownership, refused in the route with
 * a plain sentence, also to a promoted non-owner administrator;
 * backtest-versus-live parity stays gated.
 *
 * OWNER17:RES-02 superseded ACCT-A review M1's "the recipe catalog and starting
 * a recipe are the owner's": every account lists and starts recipes; another
 * account's run writes only its own results (`outputScope: "run"`), kept as
 * its own and refused to everyone else.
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
/** RES-02: runs another account starts (its own results). */
const OWN_SEARCH = "bt-20261215T120000Z-0123456789b0";
const OWN_REPLAY = "bt-20261215T130000Z-0123456789b1";
/** RES-02: what this stand-in controller's catalog says of every recipe (research `contract.py` catalog). */
const SCOPES = { outputScopes: ["run", "tree"] };
const TREES = [
  { ...SCOPES, sourceTree: "optimizer1y15m", id: "optimizer1y15m", strategy: "ma_rr_v9", timeframe: "15m", kind: "search", status: "current",
    label: "MA + R:R v9 · 15m · one-year search", universe: ["SOLUSDT", "BTCUSDT"],
    configuredDateWindow: { range: { start: "2025-07-20T00:00:00Z", split: "2026-03-11T00:00:00Z", end: "now" } },
    lockedConfig: { initialCapital: 10000, commissionPct: 0.1, slippageTicks: 2 } },
  { ...SCOPES, sourceTree: "optimizer1y5m_ma", id: "optimizer1y5m_ma", strategy: "ma_rr_v9", timeframe: "5m", kind: "search", status: "current",
    label: "MA + R:R v9 · 5m", universe: ["SOLUSDT"] },
  { ...SCOPES, sourceTree: "lean_optimizer15m", id: "lean3y15m", strategy: "mtf_lean", timeframe: "15m", kind: "replay", status: "historical",
    label: "Lean 3y replay", universe: ["SOLUSDT"], defaultWorkers: 5, algorithmOptions: { topN: 1000 } },
  // CMP-01: the controller's other kinds, as its catalog states them.
  { ...SCOPES, sourceTree: "lean_wf_15m_current", id: "lean_wf_15m_current", strategy: "mtf_lean", timeframe: "15m", kind: "walk-forward", status: "current",
    label: "Lean walk-forward", universe: ["SOLUSDT", "ETHUSDT"], defaultWorkers: 6, defaultEvaluationBudget: 12000,
    algorithmOptions: { folds: ["f1", "f2", "f3"] } },
  { ...SCOPES, sourceTree: "optimizer1y15m", id: "full3y1h", strategy: "ma_rr_v9", timeframe: "1h", kind: "replay", status: "historical", origin: "built-in",
    label: "full3y1h replay", universe: ["SOLUSDT", "ALLOUSDT"], defaultWorkers: 5, algorithmOptions: { topN: 1000 },
    // CMP-01b: a replay states its dates this way (research `_date_window`), not as `range`.
    configuredDateWindow: { holdoutStart: "2023-08-01T00:00:00Z", holdoutEnd: "2026-08-13T23:59:59Z", splitDate: "2025-07-20T00:00:00Z" } },
  { ...SCOPES, sourceTree: "custom-ma-search-v2", id: "custom-ma-search-v2", strategy: "ma_rr_v9", timeframe: "15m", kind: "search", status: "current", origin: "custom",
    label: "My MA search", universe: ["SOLUSDT"], defaultWorkers: 1 },
  { id: "stress-study", strategy: "ma_rr_v9", timeframe: "15m", kind: "stress", status: "current",
    label: "not a kind the gateway starts", universe: ["SOLUSDT"] },
];
/** The controller's own Low / Balanced / Maximum on a 10-CPU stand-in computer. */
const CPU = 10;
const PROFILES = { low: 1, balanced: 5, maximum: 10 };

/** The controller stand-in: the paths and token rule the real one has. */
function fakeController(token: string) {
  const calls: { method: string; path: string; body: unknown; token: string | undefined }[] = [];
  let busy = false;
  let state = "created";
  let distributedDown = false;
  let catalogBody: object = { trees: TREES, cpuCount: CPU, resourceProfiles: PROFILES };
  /** RES-02: runs created after `nextId` is set, with their state and their own output files. */
  let nextId = RUN;
  const own = new Map<string, { kind: string; tree: string; state: string; files: Record<string, unknown> }>();
  /** Review L1: artifact paths this stand-in refuses to read (as a moved or unreadable file). */
  const unreadable = new Set<string>();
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
      if (p === "/api/catalog") return send(200, catalogBody);
      const m = /^\/api\/runs\/(bt-[0-9A-Za-z-]+)\/(start|status|artifacts|artifact)(\?.*)?$/.exec(p);
      const ownRun = m ? own.get(m[1]!) : undefined;
      const stopM = /^\/api\/runs\/(bt-[0-9A-Za-z-]+)\/(stop|dequeue)$/.exec(p);
      const stopRun = stopM ? own.get(stopM[1]!) : undefined;
      if (stopM && stopRun) { stopRun.state = stopM[2] === "stop" ? "stop_requested" : "created"; return send(200, { state: stopRun.state }); }
      if (m && ownRun) {
        if (m[2] === "start") { ownRun.state = "running"; return send(200, { state: "running" }); }
        if (m[2] === "status") return send(200, { runId: m[1], state: ownRun.state });
        if (m[2] === "artifacts") {
          return send(200, { artifacts: [{ relativeToRun: "artifacts/effective-config.json" },
            ...Object.keys(ownRun.files).map((f) => ({ relativeToRun: f, path: `/secret/home/${f}` }))] });
        }
        const q = new URLSearchParams(m[3]!.slice(1));
        const path = q.get("path") ?? "";
        const file = ownRun.files[path];
        if (q.get("scope") !== "run" || file === undefined || unreadable.has(path)) return send(400, { error: "artifact is not in the run's discovered artifact set" });
        // Review H1: exactly what research `storage.artifact_preview` returns: .json parsed, .jsonl a LIST of
        // parsed rows (at most 500; truncated beyond), anything else text.
        if (path.endsWith(".jsonl")) {
          const lines = String(file).split("\n").filter((l) => l.trim());
          return send(200, { format: "jsonl", content: lines.slice(0, 500).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }),
            truncated: lines.length > 500 });
        }
        return send(200, typeof file === "string" ? { format: "text", content: file, truncated: false } : { format: "json", content: file, truncated: false });
      }
      if (p === "/api/distributed") {
        return distributedDown ? send(500, { error: "down" }) : send(200, {
          readAt: "2026-12-17T12:00:00Z", identity: { peerId: "self-secret-id" },
          peers: [{ peerId: "a".repeat(64), online: true, activeAssignments: 0 }, { peerId: "b".repeat(64), online: false, activeAssignments: 0 }],
          eligibility: { remoteProductionWorkTypes: ["full3y1h-replay-symbol-v1"], allOtherProductionWorkflows: "local-only" },
        });
      }
      if (p === "/api/runs" && req.method === "GET") {
        return send(200, { runs: [
          { id: RUN, createdAt: "2026-12-14T12:00:00Z", kind: "search", tree: { id: "optimizer1y15m" }, workers: 5,
            status: { state, progress: { completed: 120, total: 400 }, current: { stage: "candidate-search", symbol: "SOLUSDT", fold: null } } },
          { id: "bt-20261214T110000Z-0123456789ac", createdAt: "2026-12-14T11:00:00Z", kind: "walk-forward", tree: { id: "lean_wf_15m_current" },
            status: { state: "completed" } },
          { id: "bt-20261214T100000Z-0123456789ad", createdAt: "2026-12-14T10:00:00Z", kind: "stress", tree: { id: "stress-study" },
            status: { state: "completed" } },
          ...[...own].map(([id, r]) => ({ id, createdAt: "2026-12-15T12:00:00Z", kind: r.kind, tree: { id: r.tree }, status: { state: r.state },
            outputScope: (r as { outputScope?: string }).outputScope ?? "tree" })),
        ] });
      }
      if (p === "/api/runs" && req.method === "POST") {
        if (nextId !== RUN) {
          own.set(nextId, { kind: TREES.find((t) => t.id === body.tree)?.kind ?? "search", tree: body.tree, state: "created", files: {},
            ...(body.outputScope ? { outputScope: body.outputScope } : {}) } as never);
        }
        return send(201, { manifest: { id: nextId } });
      }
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
  return {
    server, calls, setBusy: (b: boolean) => { busy = b; }, setState: (s: string) => { state = s; },
    setDistributedDown: (b: boolean) => { distributedDown = b; }, setCatalog: (c: object) => { catalogBody = c; },
    setNextId: (id: string) => { nextId = id; }, own, unreadable,
  };
}

test("research gateway: every account, own runs only, honest when Research is down, relays recipes", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { hashPassword } = await import("../src/security/session");
  const { loginLimiter } = await import("../src/security/rateLimit");
  const { RESEARCH_UNAVAILABLE, noRecipeMessage, missingHistoryMessage } = await import("../src/api/routes/researchGateway");
  const { setKnownMarketDataReach, REFUSED_HERE_SENTENCE } = await import("../src/data/marketDataReach");
  const { upsertCandles } = await import("../src/repositories/candles");
  after(() => closePool());
  await migrate();
  // CMP-01b: Binance as this preview measured it (HTTP 451). Set, never probed: no exchange call in tests.
  const refused = { provider: "binance-spot" as const, label: "Binance Spot", host: "api.binance.com", state: "refused_here" as const,
    sentence: REFUSED_HERE_SENTENCE, detail: "api.binance.com answered HTTP 451 (restricted location).", checkedAt: "2026-12-17T12:00:00.000Z" };
  setKnownMarketDataReach(refused);
  after(() => setKnownMarketDataReach(null));
  // Saved SOLUSDT 1h prices inside full3y1h's dates (2024-01-01, 48 bars); ALLOUSDT has none.
  const hour = 3_600_000;
  const firstBar = Date.parse("2024-01-01T00:00:00Z");
  await upsertCandles(Array.from({ length: 48 }, (_, i) => ({
    symbol: "SOLUSDT", interval: "1h" as const, openTime: firstBar + i * hour, closeTime: firstBar + (i + 1) * hour - 1,
    open: 100, high: 101, low: 99, close: 100, volume: 10,
  })));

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

  await t.test("ACCT-A: every account reaches the recipe routes; the owner's leaderboards and parity are not theirs", async () => {
    const list = await as(standard, "GET", "/api/research/optimize/runs");
    assert.notEqual(list.statusCode, 403, list.body);
    assert.notEqual(list.statusCode, 401, list.body);
    // RES-02 supersedes review M1: the catalog and starting a recipe are every account's (its own
    // results; checked with the controller stand-in below). Here the Research service is not running yet.
    // (A start is only tried against the stand-in: no request here may create a run on a real service.)
    const recipes = await as(standard, "GET", "/api/research/optimize/recipes");
    assert.notEqual(recipes.statusCode, 403, recipes.body);
    assert.notEqual(recipes.json().code, "owner_research");
    // A run the account did not start (here: one the controller has, not yet recorded — the owner's Research app's).
    assert.equal((await as(standard, "GET", `/api/research/optimize/runs/${RUN}`)).statusCode, 404);
    assert.equal((await as(standard, "POST", `/api/research/optimize/runs/${RUN}/stop`, {})).statusCode, 404);
    // The Research repo's own trees and leaderboards: the installation owner account's only, refused in the route.
    for (const url of ["/api/optimizer/trees", "/api/optimizer/leaderboard", "/api/optimizer/best/SOLUSDT"]) {
      const res = await as(standard, "GET", url);
      assert.equal(res.statusCode, 404, `${url}: ${res.body}`);
      assert.equal(res.json().code, "owner_research");
    }
    assert.equal((await as(admin, "GET", "/api/optimizer/trees")).statusCode, 200, "the owner account reads its own leaderboards");
    // A promoted administrator that is not the installation owner account is refused too: ownership, not a role tier.
    const { query } = await import("../src/db/pool");
    const { forgetUser } = await import("../src/security/requestUser");
    const me = (await as(standard, "GET", "/api/auth/me")).json().user.id as string;
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [me]);
    forgetUser(me);
    assert.equal((await as(standard, "GET", "/api/optimizer/trees")).json().code, "owner_research");
    await query("UPDATE users SET role = 'user' WHERE id = $1", [me]);
    forgetUser(me);
    // Backtest-versus-live parity reads the bot's deployments (account cleanup Lane C).
    assert.equal((await as(standard, "GET", "/api/backtests/00000000-0000-4000-8000-000000000001/parity")).statusCode, 403);
    // RESFIN-01: the Backtest routes are reachable, but only for the account's own runs.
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
    // CMP-01: the full3y1h replay and a saved custom search join the two built-in searches.
    assert.deepEqual(byKey.ma_rr_v9!.recipes.map((r) => `${r.treeId}:${r.timeframe}`).sort(),
      ["custom-ma-search-v2:15m", "full3y1h:1h", "optimizer1y15m:15m", "optimizer1y5m_ma:5m"]);
    assert.deepEqual(byKey.ma_rr_v9!.recipes[0]!.effort, { quick: 50, standard: 200, thorough: 1000 });
    assert.equal(byKey.ma_rr_v9!.recipes.find((r) => r.treeId === "optimizer1y15m")!.dates.end, "now");
    // CMP-01 supersedes RES-01's "a replay tree is not an optimization recipe": the controller's
    // walk-forward, holdout and replay recipes are offered too (each with its own kind); other kinds are not.
    assert.deepEqual(byKey.mtf_lean!.recipes.map((r) => `${r.treeId}:${(r as unknown as { kind: string }).kind}`).sort(),
      ["lean3y15m:replay", "lean_wf_15m_current:walk-forward"]);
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
    // CMP-01: a replay is a recipe now, but Effort is a search's budget and is refused for it, not ignored.
    const replay = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean3y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(replay.statusCode, 422);
    assert.match(replay.json().error, /Effort applies to a search or a walk-forward; a replay runs with its own budget/);
    const stress = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "stress-study", symbols: ["SOLUSDT"] });
    assert.equal(stress.statusCode, 422, "a kind the gateway does not start is refused");
    const outside = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["DOGEUSDT"], effort: "quick" });
    assert.equal(outside.statusCode, 422);
    assert.match(outside.json().error, /DOGEUSDT/);
    const effort = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "max" });
    assert.equal(effort.statusCode, 400);
    // Review CMP-01 LOW 1: an inherited object name is not an effort.
    for (const inherited of ["toString", "constructor", "__proto__"]) {
      const r = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: inherited });
      assert.equal(r.statusCode, 400, inherited);
    }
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
    const replay = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean3y15m", symbols: [coinbase] });
    assert.equal(replay.statusCode, 422, "replay/holdout recipes stay on their Binance candidates");
    assert.match(replay.json().error, /re-tests settings found on Binance pairs/);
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

  await t.test("CMP-01: recipes carry the controller's computer limits and other computers as counts only", async () => {
    const res = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(body.resources, { cpuCount: CPU, profiles: PROFILES });
    assert.equal(body.helpers.usableHere, false, "helper work is never offered as usable here");
    assert.match(body.helpers.reason, /Binance-only full3y1h replay/);
    assert.deepEqual([body.helpers.paired, body.helpers.online, body.helpers.working], [2, 1, 0]);
    assert.deepEqual(body.helpers.workTypes, ["full3y1h-replay-symbol-v1"]);
    assert.doesNotMatch(res.body, /self-secret-id|aaaaaaaa/, "no device identity is relayed");
    const ma = (body.strategies as { key: string; recipes: Record<string, unknown>[] }[]).find((s) => s.key === "ma_rr_v9")!;
    const full = ma.recipes.find((r) => r.treeId === "full3y1h")!;
    assert.deepEqual([full.kind, full.topN, full.defaultWorkers, full.takesMarkets], ["replay", 1000, 5, false]);
    const custom = ma.recipes.find((r) => r.treeId === "custom-ma-search-v2")!;
    assert.deepEqual([custom.kind, custom.origin], ["search", "custom"], "a custom definition saved in Research is a preset too");
    const lean = (body.strategies as { key: string; recipes: Record<string, unknown>[] }[]).find((s) => s.key === "mtf_lean")!;
    const wf = lean.recipes.find((r) => r.kind === "walk-forward")!;
    assert.deepEqual([wf.folds, wf.ownBudget, wf.budgetUnit, wf.takesMarkets], [["f1", "f2", "f3"], 12000, "settings tested per symbol per fold", true]);

    fake.setDistributedDown(true);
    const down = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(down.statusCode, 200, "helper status failing never hides the recipes");
    assert.equal(down.json().helpers, null);
    fake.setDistributedDown(false);
  });

  await t.test("CMP-01: computer use passes through as the controller's own counts, clamped to Maximum; omitted is unchanged", async () => {
    const created = () => fake.calls.filter((c) => c.method === "POST" && c.path === "/api/runs").at(-1)!.body as Record<string, unknown>;
    for (const [workers, sent, clamped] of [["low", 1, false], ["balanced", 5, false], ["maximum", 10, false], [3, 3, false], [64, 10, true]] as const) {
      const res = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick", workers });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(created().workers, sent, `workers ${workers}`);
      assert.deepEqual(res.json().workers, { requested: workers, effective: sent, clamped });
    }
    const plain = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(plain.statusCode, 201);
    assert.equal("workers" in created(), false, "no choice: the recipe's own worker default, exactly as before");
    assert.equal(plain.json().workers, null);
    for (const bad of [0, -2, 2.5, "all", "8", true, null]) {
      const r = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick", workers: bad });
      assert.equal(r.statusCode, 400, `workers ${JSON.stringify(bad)}`);
    }
    fake.setCatalog({ trees: TREES });
    const older = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick", workers: "maximum" });
    assert.equal(older.statusCode, 409, "a controller that states no limits gets no worker count from here");
    fake.setCatalog({ trees: TREES, cpuCount: CPU, resourceProfiles: PROFILES });
  });

  await t.test("CMP-01: walk-forward folds and holdout/replay topN pass through, checked against the recipe", async () => {
    const created = () => fake.calls.filter((c) => c.method === "POST" && c.path === "/api/runs").at(-1)!.body as Record<string, unknown>;
    const wf = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], folds: ["f1", "f3"], workers: "balanced" });
    assert.equal(wf.statusCode, 201, wf.body);
    assert.deepEqual(created(), { name: "Walk-forward mtf_lean 15m", tree: "lean_wf_15m_current", symbols: ["SOLUSDT"], workers: 5, algorithmOptions: { folds: ["f1", "f3"] } },
      "no evaluationBudget: the walk-forward runs with its own");
    const wfAll = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT", "instrument:v1:COINBASE:spot:BTC:USD:USD:spot"] });
    assert.equal(wfAll.statusCode, 201, "a walk-forward also runs on a market off Binance");
    assert.deepEqual(created(), { name: "Walk-forward mtf_lean 15m", tree: "lean_wf_15m_current", symbols: ["SOLUSDT", "instrument:v1:COINBASE:spot:BTC:USD:USD:spot"] });
    // R25: a smaller training budget per symbol per fold passes through, bounded by the recipe's own (12,000 here).
    const small = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], effort: "thorough" });
    assert.equal(small.statusCode, 201, small.body);
    assert.equal(small.json().evaluationBudget, 1000);
    assert.deepEqual(created(), { name: "Walk-forward mtf_lean 15m · thorough", tree: "lean_wf_15m_current", symbols: ["SOLUSDT"], evaluationBudget: 1000 });
    const badFold = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], folds: ["f9"] });
    assert.equal(badFold.statusCode, 422);
    assert.match(badFold.json().error, /f9/);
    const replay = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], topN: 1 });
    assert.equal(replay.statusCode, 201, replay.body);
    assert.deepEqual(created(), { name: "Replay ma_rr_v9 1h", tree: "full3y1h", symbols: ["SOLUSDT"], algorithmOptions: { topN: 1 } });
    assert.ok(!fake.calls.some((c) => c.path.endsWith("/distribute")), "nothing here hands work to other computers");
    for (const [payload, status] of [
      [{ treeId: "full3y1h", symbols: ["SOLUSDT"], topN: 1001 }, 422],
      [{ treeId: "full3y1h", symbols: ["SOLUSDT"], topN: 0 }, 400],
      [{ treeId: "full3y1h", symbols: ["SOLUSDT"], folds: ["f1"] }, 422],
      [{ treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick", topN: 5 }, 422],
      [{ treeId: "optimizer1y15m", symbols: ["SOLUSDT"] }, 400],
      [{ treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], folds: [] }, 400],
      [{ treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], effort: "max" }, 400],
    ] as const) {
      const r = await as(admin, "POST", "/api/research/optimize/runs", payload);
      assert.equal(r.statusCode, status, `${JSON.stringify(payload)}: ${r.body}`);
    }
  });

  await t.test("CMP-01b: a replay shows the saved prices it reads per symbol and refuses, in words, a symbol with none", async () => {
    const res = await as(admin, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    const ma = (body.strategies as { key: string; recipes: Record<string, unknown>[] }[]).find((s) => s.key === "ma_rr_v9")!;
    const full = ma.recipes.find((r) => r.treeId === "full3y1h")! as Record<string, any>;
    // F2: the replay's own dates, not "? → today". Its splitDate is where the settings were CHOSEN (in-sample after it),
    // so it is never the search `split` the page calls the out-of-sample check (review CMP-01b HIGH).
    assert.deepEqual(full.dates, { start: "2023-08-01T00:00:00Z", split: null, end: "2026-08-13T23:59:59Z", selectedFrom: "2025-07-20T00:00:00Z" });
    const search15 = ma.recipes.find((r) => r.treeId === "optimizer1y15m")! as Record<string, any>;
    assert.equal(search15.dates.split, "2026-03-11T00:00:00Z", "a search's split is unchanged");
    assert.equal("selectedFrom" in search15.dates, false);
    assert.match(full.history.source, /saved on this server: saved history, not live, and nothing is downloaded/);
    // Review CMP-01b MEDIUM: only the recipe's own timeframe is checked, and it says so.
    assert.match(full.history.source, /Only 1h prices are checked here; other timeframes its saved settings use are read when it runs, and a setting that needs one that is not saved fails on its own while the run carries on \(its log counts the failed settings\)\.$/);
    assert.deepEqual(full.history.window, { start: "2023-08-01T00:00:00Z", end: "2026-08-13T23:59:59Z" });
    assert.deepEqual(full.history.symbols, [
      { symbol: "SOLUSDT", bars: 48, first: "2024-01-01T00:00:00.000Z", last: "2024-01-02T23:00:00.000Z" },
      { symbol: "ALLOUSDT", bars: 0, first: null, last: null },
    ]);
    assert.equal(full.history.missing, missingHistoryMessage("replay", "1h", ["ALLOUSDT"], refused));
    assert.match(full.history.missing, /^This server has no saved Binance 1h prices for ALLOUSDT .*never downloads them; Binance does not serve this computer's location, so those prices cannot be loaded here\.$/);
    const search = ma.recipes.find((r) => r.treeId === "optimizer1y15m")!;
    assert.equal("history" in search, false, "a search's dates run to today; only re-tests carry saved-history coverage");

    fake.calls.length = 0;
    const missing = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT", "ALLOUSDT"], topN: 1 });
    assert.equal(missing.statusCode, 422, missing.body);
    assert.equal(missing.json().error, missingHistoryMessage("replay", "1h", ["ALLOUSDT"], refused));
    assert.ok(!fake.calls.some((c) => c.method === "POST"), "nothing was created or started");
    const saved = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], topN: 1 });
    assert.equal(saved.statusCode, 201, "a symbol with saved prices runs");
    // Binance reachable (or unknown): still refused, without the location clause; a replay never downloads.
    assert.doesNotMatch(missingHistoryMessage("holdout", "1h", ["ALLOUSDT"], null), /location/);
  });

  await t.test("CMP-01: runs list the startable kinds with measured progress, workers and the current unit", async () => {
    fake.setState("running");
    const res = await as(admin, "GET", "/api/research/optimize/runs");
    assert.equal(res.statusCode, 200, res.body);
    const runs = res.json().runs as Record<string, unknown>[];
    assert.deepEqual(runs.map((r) => r.kind), ["search", "walk-forward"], "a stress run is not listed here");
    assert.deepEqual([runs[0]!.workers, runs[0]!.progress, runs[0]!.current], [5, { completed: 120, total: 400 }, { symbol: "SOLUSDT", fold: null }]);
    assert.deepEqual(runs[1]!.progress, { completed: null, total: null }, "no measurement is not a zero");
  });

  await t.test("CMP-01 / RES-02 (supersedes ACCT-A review M1): another account never writes into the owner's results, with any control", async () => {
    // A Research service too old to keep a run's results apart: refused for another account, nothing created.
    fake.setCatalog({ trees: TREES.map((tree) => { const { outputScopes: _o, ...older } = tree as Record<string, unknown>; return older; }), cpuCount: CPU, resourceProfiles: PROFILES });
    fake.calls.length = 0;
    const { RESULTS_NOT_SEPARATE } = await import("../src/api/routes/researchGateway");
    for (const payload of [
      { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick", workers: "maximum" },
      { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"], folds: ["f1"] },
    ]) {
      const r = await as(standard, "POST", "/api/research/optimize/runs", payload);
      assert.equal(r.statusCode, 409, r.body);
      assert.deepEqual(r.json(), { code: "results_not_separate", error: RESULTS_NOT_SEPARATE });
    }
    // A holdout/replay needs one of the account's own searches; a custom recipe is the owner's.
    assert.equal((await as(standard, "POST", "/api/research/optimize/runs", { treeId: "custom-ma-search-v2", symbols: ["SOLUSDT"], effort: "quick" })).statusCode, 422);
    assert.ok(!fake.calls.some((c) => c.method === "POST"), "nothing was created or started");
    fake.setCatalog({ trees: TREES, cpuCount: CPU, resourceProfiles: PROFILES });
  });

  await t.test("CMP-07: a recipe run records who started it; it is in that account's run history and nobody else's", async () => {
    const { query } = await import("../src/db/pool");
    const { rows: [rec] } = await query<{ owner_user_id: string | null; tree_id: string; kind: string; symbols: string[]; settings: object }>(
      "SELECT owner_user_id, tree_id, kind, symbols, settings FROM research_recipe_runs WHERE run_id = $1", [RUN]);
    const { rows: [owner] } = await query<{ id: string }>("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1");
    assert.equal(rec?.owner_user_id, owner!.id, "the starter is recorded from the session");
    // The first start is the record; later starts of the same controller id never change its owner.
    assert.deepEqual([rec!.tree_id, rec!.kind, rec!.symbols, rec!.settings], ["optimizer1y15m", "search", ["SOLUSDT"], { effort: "quick" }]);

    fake.setState("running");
    const mine = await as(admin, "GET", "/api/runs");
    assert.equal(mine.statusCode, 200, mine.body);
    const recipes = (mine.json().runs as { kind: string; id: string; state: string; recipe: { treeId: string }; symbols: string[];
      progress: unknown; where: string }[]).filter((r) => r.kind === "recipe");
    assert.deepEqual(recipes.map((r) => r.id), [RUN, "bt-20261214T110000Z-0123456789ac"],
      "the started run, and a run started in the Research app itself (the owner account's, ACCT-A); never a kind this page cannot start");
    assert.deepEqual([recipes[0]!.state, recipes[0]!.recipe.treeId, recipes[0]!.symbols, recipes[0]!.progress, recipes[0]!.where],
      ["running", "optimizer1y15m", ["SOLUSDT"], { done: 120, finished: 120, total: 400 }, null],
      "review L1: where a recipe ran is not reported yet, so it is not claimed to be this server");
    assert.equal(recipes[1]!.state, "done");
    const one = await as(admin, "GET", `/api/runs/recipe/${RUN}`);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(one.json().run.state, "running");

    // Another account: none of the owner's recipe runs is listed, and the reference is not found.
    const theirs = await as(standard, "GET", "/api/runs");
    assert.equal(theirs.statusCode, 200, theirs.body);
    assert.deepEqual((theirs.json().runs as { kind: string }[]).filter((r) => r.kind === "recipe"), []);
    assert.equal((await as(standard, "GET", `/api/runs/recipe/${RUN}`)).statusCode, 404);

    // A run recorded to another account: not listed, not readable, not stoppable here.
    const { rows: [other] } = await query<{ id: string }>("SELECT id FROM users WHERE role <> 'admin' LIMIT 1");
    await query("UPDATE research_recipe_runs SET owner_user_id = $2 WHERE run_id = $1", [RUN, other!.id]);
    fake.calls.length = 0;
    const listed = await as(admin, "GET", "/api/research/optimize/runs");
    assert.ok(!(listed.json().runs as { id: string }[]).some((r) => r.id === RUN));
    assert.equal((await as(admin, "GET", `/api/research/optimize/runs/${RUN}`)).statusCode, 404);
    assert.equal((await as(admin, "POST", `/api/research/optimize/runs/${RUN}/stop`)).statusCode, 404);
    assert.ok(!fake.calls.some((c) => c.path.startsWith(`/api/runs/${RUN}/`)), "nothing about it reached the controller");
    assert.equal((await as(admin, "GET", `/api/runs/recipe/${RUN}`)).statusCode, 404);
    assert.ok(!((await as(admin, "GET", "/api/runs")).json().runs as { id: string }[]).some((r) => r.id === RUN));
    // ACCT-A: and the account it is recorded to reads it, lists it and finds it in its history.
    assert.equal((await as(standard, "GET", `/api/research/optimize/runs/${RUN}`)).statusCode, 200);
    assert.ok(((await as(standard, "GET", "/api/research/optimize/runs")).json().runs as { id: string }[]).some((r) => r.id === RUN));
    assert.equal((await as(standard, "GET", `/api/runs/recipe/${RUN}`)).statusCode, 200);
    // Review M1: started here by an account since deleted — nobody's. Hidden everywhere, never re-recorded as pre-ownership.
    await query("UPDATE research_recipe_runs SET owner_user_id = NULL WHERE run_id = $1", [RUN]);
    assert.ok(!((await as(admin, "GET", "/api/runs")).json().runs as { id: string }[]).some((r) => r.id === RUN));
    assert.ok(!((await as(admin, "GET", "/api/research/optimize/runs")).json().runs as { id: string }[]).some((r) => r.id === RUN));
    assert.equal((await as(admin, "GET", `/api/research/optimize/runs/${RUN}`)).statusCode, 404);
    assert.equal((await as(admin, "POST", `/api/research/optimize/runs/${RUN}/stop`)).statusCode, 404);
    assert.equal((await as(admin, "GET", `/api/runs/recipe/${RUN}`)).statusCode, 404);
    const { rows: [orphan] } = await query<{ owner_user_id: string | null; started_in_platform: boolean }>(
      "SELECT owner_user_id, started_in_platform FROM research_recipe_runs WHERE run_id = $1", [RUN]);
    assert.deepEqual(orphan, { owner_user_id: null, started_in_platform: true }, "the list's backfill did not adopt it");
    await query("UPDATE research_recipe_runs SET owner_user_id = $2 WHERE run_id = $1", [RUN, owner!.id]);
  });

  await t.test("CMP-07 review L3: a recipe run nobody has listed yet can be read by its reference", async () => {
    const WF = "bt-20261214T110000Z-0123456789ac";
    await (await import("../src/db/pool")).query("DELETE FROM research_recipe_runs WHERE run_id = $1", [WF]);
    assert.equal((await as(standard, "GET", `/api/research/optimize/runs/${WF}`)).statusCode, 404,
      "ACCT-A: an unrecorded run is the Research app's, i.e. the owner account's");
    const res = await as(admin, "GET", `/api/runs/recipe/${WF}`);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().run.state, "done");
    assert.equal((await as(standard, "GET", `/api/runs/recipe/${WF}`)).statusCode, 404);
  });

  await t.test("CMP-07 review L2: failing to record an unlisted run does not hide the states read from the service", async () => {
    const { query } = await import("../src/db/pool");
    const WF = "bt-20261214T110000Z-0123456789ac";
    await query("DELETE FROM research_recipe_runs WHERE run_id = $1", [WF]);
    await query(`ALTER TABLE research_recipe_runs ADD CONSTRAINT cmp07_refuse_wf CHECK (run_id <> '${WF}')`);
    try {
      fake.setState("running");
      const res = await as(admin, "GET", "/api/runs");
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().recipesNote, null, "the service WAS read; nothing says otherwise");
      const mine = (res.json().runs as { id: string; state: string }[]).find((r) => r.id === RUN);
      assert.equal(mine?.state, "running", "the live state stands");
    } finally {
      await query("ALTER TABLE research_recipe_runs DROP CONSTRAINT cmp07_refuse_wf");
    }
  });

  await t.test("CMP-07: the Research service down leaves recipe runs listed with an unknown state, said in words", async () => {
    const env = process.env.RESEARCH_CONTROLLER_TOKEN;
    process.env.RESEARCH_CONTROLLER_TOKEN = "wrong";
    const res = await as(admin, "GET", "/api/runs");
    process.env.RESEARCH_CONTROLLER_TOKEN = env;
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.json().recipesNote, /could not be read/);
    const recipes = (res.json().runs as { kind: string; state: string }[]).filter((r) => r.kind === "recipe");
    assert.ok(recipes.length > 0 && recipes.every((r) => r.state === "unknown"));
  });
  await t.test("RES-02: every account runs recipes on its own results; nobody else reads them, and the owner's stay apart", async () => {
    const { query } = await import("../src/db/pool");
    const me = (await as(standard, "GET", "/api/auth/me")).json().user.id as string;
    type R = { treeId: string; kind: string; origin: string; resultsScope: string; earlierSettings: number | null;
      retestsOwn?: { sourceTree: string; runs: { id: string; symbols: string[] }[] } | null };
    const recipesOf = async (cookie: string) => ((await as(cookie, "GET", "/api/research/optimize/recipes")).json().strategies as { recipes: R[] }[])
      .flatMap((s) => s.recipes);

    // The catalog: every account; the owner's custom definitions and leaderboard counts are not another account's.
    const theirs = await recipesOf(standard);
    assert.ok(!theirs.some((r) => r.origin === "custom"), "the owner's custom recipe is not offered");
    assert.ok(theirs.every((r) => r.resultsScope === "run" && r.earlierSettings === null));
    assert.deepEqual(theirs.find((r) => r.treeId === "full3y1h")!.retestsOwn, { sourceTree: "optimizer1y15m", runs: [] });
    const owners = await recipesOf(admin);
    assert.ok(owners.some((r) => r.origin === "custom") && owners.every((r) => r.resultsScope === "tree" && r.retestsOwn === undefined));

    // A holdout/replay before the account has a search of its own: refused in words, nothing created.
    fake.calls.length = 0;
    const early = await as(standard, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"] });
    assert.equal(early.statusCode, 422, early.body);
    assert.match(early.json().error, /Choose one of your own finished optimizer1y15m searches to re-test/);
    // The owner's run is not this account's to re-test.
    assert.equal((await as(standard, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: RUN })).statusCode, 404);
    assert.ok(!fake.calls.some((c) => c.method === "POST"), "nothing created");

    // A search: created in the run's own output scope, recorded as this account's.
    fake.setNextId(OWN_SEARCH);
    const started = await as(standard, "POST", "/api/research/optimize/runs", { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(started.statusCode, 201, started.body);
    assert.equal(started.json().resultsScope, "run");
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/api/runs")!;
    assert.deepEqual(create.body, { name: "Optimize ma_rr_v9 15m · quick", tree: "optimizer1y15m", symbols: ["SOLUSDT"], evaluationBudget: 50, outputScope: "run" });
    const { rows: [rec] } = await query<{ owner_user_id: string; output_scope: string }>(
      "SELECT owner_user_id, output_scope FROM research_recipe_runs WHERE run_id = $1", [OWN_SEARCH]);
    assert.deepEqual(rec, { owner_user_id: me, output_scope: "run" });

    // While it runs: what it has written so far, provisional and not kept.
    fake.own.get(OWN_SEARCH)!.files["artifacts/output/best/SOLUSDT.json"] = {
      score: 12.5, params: { len: 20 }, inputs_to_apply: { "Fast length": 20, secretPath: "/x/" + "y".repeat(90) },
      metrics: { net_pct: 8.2, dd_pct: 3.1, win_rate: 55, trades: 61, profit_factor: 1.7 },
    };
    fake.own.get(OWN_SEARCH)!.files["artifacts/output/results/SOLUSDT.jsonl"] = "{}\n";
    const running = await as(standard, "GET", `/api/research/optimize/runs/${OWN_SEARCH}/results`);
    assert.equal(running.statusCode, 200, running.body);
    assert.equal(running.json().scope, "run");
    assert.equal(running.json().results.provisional, true);
    assert.deepEqual(running.json().results.search, [{ symbol: "SOLUSDT", score: 12.5, inputs: { "Fast length": 20 },
      metrics: { netPct: 8.2, ddPct: 3.1, winRate: 55, trades: 61, profitFactor: 1.7 }, outOfSample: null, full: null }]);
    assert.ok(!running.body.includes("/secret/home"), "no path from the Research computer");
    assert.equal((await query("SELECT 1 FROM research_recipe_results WHERE run_id = $1", [OWN_SEARCH])).rowCount, 0);

    // Another account (here the installation owner) reads nothing of it: not its results, not its run, not its history.
    for (const url of [`/api/research/optimize/runs/${OWN_SEARCH}/results`, `/api/research/optimize/runs/${OWN_SEARCH}`, `/api/runs/recipe/${OWN_SEARCH}`]) {
      assert.equal((await as(admin, "GET", url)).statusCode, 404, url);
    }
    assert.equal((await as(admin, "POST", `/api/research/optimize/runs/${OWN_SEARCH}/stop`)).statusCode, 404);
    assert.ok(!((await as(admin, "GET", "/api/research/optimize/runs")).json().runs as { id: string }[]).some((r) => r.id === OWN_SEARCH));

    // Finished: the list keeps its results as this account's; they are served even with the service gone.
    fake.own.get(OWN_SEARCH)!.state = "completed";
    const listed = await as(standard, "GET", "/api/research/optimize/runs");
    assert.equal((listed.json().runs as { id: string; resultsScope: string }[]).find((r) => r.id === OWN_SEARCH)!.resultsScope, "run");
    const { rows: [kept] } = await query<{ owner_user_id: string; state: string }>(
      "SELECT owner_user_id, state FROM research_recipe_results WHERE run_id = $1", [OWN_SEARCH]);
    assert.deepEqual(kept, { owner_user_id: me, state: "completed" });
    const token = process.env.RESEARCH_CONTROLLER_TOKEN;
    process.env.RESEARCH_CONTROLLER_TOKEN = "wrong";
    const offline = await as(standard, "GET", `/api/research/optimize/runs/${OWN_SEARCH}/results`);
    process.env.RESEARCH_CONTROLLER_TOKEN = token;
    assert.equal(offline.statusCode, 200, offline.body);
    assert.equal(offline.json().results.provisional, false);
    assert.equal(offline.json().results.search[0].score, 12.5);
    // The owner's leaderboards never saw it: its run was tree scope, its results route says so.
    assert.equal((await as(admin, "GET", `/api/research/optimize/runs/${RUN}/results`)).json().scope, "tree");

    // A replay of this account's own finished search: offered, created with it as the candidates, its symbols only.
    const replay = (await recipesOf(standard)).find((r) => r.treeId === "full3y1h")!;
    assert.deepEqual(replay.retestsOwn!.runs.map((r) => [r.id, r.symbols]), [[OWN_SEARCH, ["SOLUSDT"]]]);
    assert.equal((await as(standard, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["ALLOUSDT"], fromRun: OWN_SEARCH })).statusCode, 422,
      "a symbol the search did not run on is not re-tested");
    fake.setNextId(OWN_REPLAY);
    fake.calls.length = 0;
    const retest = await as(standard, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: OWN_SEARCH, topN: 5 });
    assert.equal(retest.statusCode, 201, retest.body);
    const body = fake.calls.find((c) => c.method === "POST" && c.path === "/api/runs")!.body as Record<string, unknown>;
    assert.deepEqual([body.outputScope, body.parentRunId, body.algorithmOptions], ["run", OWN_SEARCH, { topN: 5 }]);
    fake.own.get(OWN_REPLAY)!.state = "completed";
    fake.own.get(OWN_REPLAY)!.files["artifacts/output/out/SOLUSDT.jsonl"] = [
      { rank: 2, in_sample: { score: 9, net: 7, dd: 2, trades: 50 }, holdout: { net_pct: -1.5, dd_pct: 4, trades: 30 } },
      { rank: 1, in_sample: { score: 12.5, net: 8.2, dd: 3.1, trades: 61 }, holdout: { net_pct: 2.5, dd_pct: 2, trades: 33 } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const retested = (await as(standard, "GET", `/api/research/optimize/runs/${OWN_REPLAY}/results`)).json();
    assert.equal(retested.fromRun, OWN_SEARCH);
    assert.deepEqual(retested.results.retests[0].rows.map((r: { rank: number; retest: { netPct: number } }) => [r.rank, r.retest.netPct]), [[1, 2.5], [2, -1.5]]);
    // Another account's search is not the owner's to re-test either (not found, before the service is asked);
    // and the owner passes none of its own: its holdouts re-test its leaderboards, as before.
    assert.equal((await as(admin, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: OWN_SEARCH })).statusCode, 404);
    const ownerRetest = await as(admin, "POST", "/api/research/optimize/runs", { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: RUN });
    assert.equal(ownerRetest.statusCode, 422, ownerRetest.body);
    assert.match(ownerRetest.json().error, /re-tests the saved settings of your leaderboards/);
    fake.setNextId(RUN);
  });
  await t.test("RES-02 review fixes: no partial summary is kept (L1), an unrecorded run never starts (L2), deletion stops live runs (L3)", async () => {
    const { query } = await import("../src/db/pool");
    const { accountRecipeRunIds, stopRecipeRuns } = await import("../src/api/routes/researchGateway");
    const me = (await as(standard, "GET", "/api/auth/me")).json().user.id as string;
    const start = async (id: string, payload: object) => { fake.setNextId(id); return as(standard, "POST", "/api/research/optimize/runs", payload); };

    // L1: a walk-forward whose second fold file cannot be read: shown provisional, said, NOT kept; kept once readable.
    const WF = "bt-20261215T140000Z-0123456789b2";
    assert.equal((await start(WF, { treeId: "lean_wf_15m_current", symbols: ["SOLUSDT"] })).statusCode, 201);
    const fold = (f: string) => ({ fold: f, symbol: "SOLUSDT", train: { evals: 10, valid: 9 }, test: {}, rules: { peak: { train_score: 1, test_metrics: { net_pct: 2 } } } });
    Object.assign(fake.own.get(WF)!.files, { "artifacts/output/folds/f1/SOLUSDT.json": fold("f1"), "artifacts/output/folds/f2/SOLUSDT.json": fold("f2") });
    fake.own.get(WF)!.state = "completed";
    fake.unreadable.add("artifacts/output/folds/f2/SOLUSDT.json");
    const partial = (await as(standard, "GET", `/api/research/optimize/runs/${WF}/results`)).json();
    assert.equal(partial.results.provisional, true, "not final while a file is unread");
    assert.match(partial.results.incomplete, /1 result file\(s\) could not be read yet/);
    assert.equal(partial.results.folds.length, 1);
    await as(standard, "GET", "/api/research/optimize/runs");
    assert.equal((await query("SELECT 1 FROM research_recipe_results WHERE run_id = $1", [WF])).rowCount, 0, "neither the read nor the list kept it");
    fake.unreadable.clear();
    const whole = (await as(standard, "GET", `/api/research/optimize/runs/${WF}/results`)).json();
    assert.deepEqual([whole.results.provisional, whole.results.incomplete, whole.results.folds.length], [false, null, 2]);
    assert.equal((await query("SELECT 1 FROM research_recipe_results WHERE run_id = $1", [WF])).rowCount, 1);

    // L2: recording another account's run fails: it is not started, and the owner never sees it.
    const LOST = "bt-20261215T150000Z-0123456789b3";
    await query(`ALTER TABLE research_recipe_runs ADD CONSTRAINT res02_refuse_lost CHECK (run_id <> '${LOST}')`);
    fake.calls.length = 0;
    try {
      const refused = await start(LOST, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
      assert.equal(refused.statusCode, 503, refused.body);
      assert.match(refused.json().error, /could not be recorded as yours, so it was not started/);
      assert.ok(!fake.calls.some((c) => c.path === `/api/runs/${LOST}/start` || c.path === `/api/runs/${LOST}/queue`), "never started");
      assert.ok(!((await as(admin, "GET", "/api/research/optimize/runs")).json().runs as { id: string }[]).some((r) => r.id === LOST));
    } finally {
      await query("ALTER TABLE research_recipe_runs DROP CONSTRAINT res02_refuse_lost");
    }
    assert.equal(fake.own.get(LOST)!.state, "created");
    assert.ok(!((await as(admin, "GET", "/api/research/optimize/runs")).json().runs as { id: string }[]).some((r) => r.id === LOST),
      "an unrecorded run-scope run is nobody's, not the owner's");
    assert.ok(!((await as(admin, "GET", "/api/runs")).json().runs as { id: string }[]).some((r) => r.id === LOST));
    const { rows: [lost] } = await query<{ owner_user_id: string | null; started_in_platform: boolean }>(
      "SELECT owner_user_id, started_in_platform FROM research_recipe_runs WHERE run_id = $1", [LOST]);
    assert.deepEqual(lost, { owner_user_id: null, started_in_platform: true }, "the history's backfill records it as nobody's");

    // Recheck M1: a history read that backfilled this fresh run as nobody's before the start recorded it
    // (the race) is taken over by its starter, and the run starts as theirs …
    const RACED = "bt-20261215T153000Z-0123456789c1";
    await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, output_scope, tree_id, kind, name)
                 VALUES ($1, NULL, true, 'run', 'optimizer1y15m', 'search', 'raced')`, [RACED]);
    fake.calls.length = 0;
    const raced = await start(RACED, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(raced.statusCode, 201, raced.body);
    const { rows: [racedRow] } = await query<{ owner_user_id: string | null }>(
      "SELECT owner_user_id FROM research_recipe_runs WHERE run_id = $1", [RACED]);
    assert.equal(racedRow?.owner_user_id, me, "the backfilled nobody's record now names its starter");
    assert.ok(fake.calls.some((c) => c.path === `/api/runs/${RACED}/start` || c.path === `/api/runs/${RACED}/queue`));
    assert.equal((await as(standard, "GET", `/api/research/optimize/runs/${RACED}`)).statusCode, 200, "and the starter can see it");
    // … but a record that already names another account is never taken over: not recorded → not started.
    const TAKEN = "bt-20261215T154000Z-0123456789c2";
    await query(`INSERT INTO research_recipe_runs (run_id, owner_user_id, started_in_platform, output_scope, tree_id, kind, name)
                 VALUES ($1, (SELECT id FROM users WHERE id <> $2 LIMIT 1), true, 'run', 'optimizer1y15m', 'search', 'taken')`, [TAKEN, me]);
    fake.calls.length = 0;
    const taken = await start(TAKEN, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" });
    assert.equal(taken.statusCode, 503, taken.body);
    assert.ok(!fake.calls.some((c) => c.path === `/api/runs/${TAKEN}/start` || c.path === `/api/runs/${TAKEN}/queue`), "never started");
    assert.notEqual((await query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM research_recipe_runs WHERE run_id = $1", [TAKEN])).rows[0]?.owner_user_id, me);

    // L3: the stop is callable on its own (skips ended runs) …
    const LIVE = "bt-20261215T160000Z-0123456789b4";
    assert.equal((await start(LIVE, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" })).statusCode, 201);
    assert.equal(fake.own.get(LIVE)!.state, "running");
    const ids = await accountRecipeRunIds(me);
    assert.ok(ids.includes(LIVE) && ids.includes(OWN_SEARCH));
    assert.deepEqual(await stopRecipeRuns([OWN_SEARCH, LIVE]), [LIVE], "only the live one is asked to stop");
    assert.equal(fake.own.get(LIVE)!.state, "stop_requested");
    // … and deleting the account through its route stops its live runs.
    const LAST = "bt-20261215T170000Z-0123456789b5";
    assert.equal((await start(LAST, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"], effort: "quick" })).statusCode, 201);
    fake.setNextId(RUN);
    loginLimiter.reset("127.0.0.1");
    const deleted = await app.inject({ method: "DELETE", url: "/api/auth/account", headers: { cookie: standard },
      payload: { confirm: "DELETE", credential: { password: "correct horse battery" } } });
    assert.equal(deleted.statusCode, 200, deleted.body);
    for (let i = 0; i < 50 && fake.own.get(LAST)!.state !== "stop_requested"; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.own.get(LAST)!.state, "stop_requested", "a deleted account's run does not keep running");
    assert.equal((await as(admin, "GET", `/api/research/optimize/runs/${LAST}/results`)).statusCode, 404, "and nobody can read it");
  });
});
