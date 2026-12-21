/**
 * AI connection tokens (ticket MCP-01) through the real API and session gate
 * against a real PostgreSQL: created only by a confirmed session, stored as a
 * hash, shown once; a bearer token acts as its own account only, reaches only
 * the allowlisted routes and scopes (administrators included), and stops
 * working on revocation, expiry, sign-out-everywhere and role changes.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_ai_connections`;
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

const ADMIN_PASSWORD = "owner password";
const USER_PASSWORD = "correct horse battery";
const TOKEN = /^tsk_[A-Za-z0-9_-]{43}$/;

test("AI connection tokens", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { bearerFailureLimiter, loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { hashPassword } = await import("../src/security/session");
  const { forgetUser } = await import("../src/security/requestUser");
  const { setRole } = await import("../src/scripts/setRole");
  const { AI_ROUTES } = await import("../src/security/aiTokens");

  after(() => closePool());
  await migrate();

  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, ownerEmail: config.ownerEmail, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, cookieSecure: config.cookieSecure,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "ai-connections-test-session-secret-00000000000", allowSignups: true,
    emailFrom: "", ownerEmail: "boss@example.com", adminUsername: "owner", adminPasswordHash: hashPassword(ADMIN_PASSWORD),
    cookieSecure: false,
  });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  type Res = { headers: Record<string, unknown> };
  const session = (res: Res) => {
    const raw = [res.headers["set-cookie"]].flat().filter(Boolean) as string[];
    const value = raw.map((c) => /^srtrend_session=([^;]*)/.exec(c)?.[1]).find((v) => v !== undefined);
    return value ? `srtrend_session=${value}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    bearerFailureLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...(cookie ? { cookie } : {}), ...headers },
      ...(payload ? { payload } : {}) });
  };
  const bearer = (token: string, method: string, url: string, payload?: object) =>
    call(null, method, url, payload, { authorization: `Bearer ${token}` });
  const login = async (username: string, password: string) => {
    const res = await call(null, "POST", "/api/auth/login", { username, password });
    assert.equal(res.statusCode, 200, res.body);
    return session(res)!;
  };
  const signupAs = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: USER_PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: session(res)! };
  };
  const createToken = async (cookie: string, userId: string, access: "look" | "edit", password = USER_PASSWORD) => {
    stepUpLimiter.reset(userId);
    const res = await call(cookie, "POST", "/api/auth/ai-connections",
      { name: `Claude Code ${access}`, access, credential: { password } });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { token: string; connection: { id: string; scopes: string[] }; connect: { backendDir: string | null } };
    return { token: body.token, id: body.connection.id, scopes: body.connection.scopes, backendDir: body.connect.backendDir };
  };

  const boss = await signupAs("boss@example.com");
  const ada = await signupAs("ada@example.com");
  const bob = await signupAs("bob@example.com");

  // Bob's private things, made in his browser.
  const bobLayout = (await call(bob.cookie, "POST", "/api/layouts",
    { name: "Bob swing", symbol: "BTCUSDT", timeframe: "1h", strategyKey: "ma_rr_v9" })).json() as { id: string };
  const bobScript = (await call(bob.cookie, "POST", "/api/pine",
    { name: "Bob secret", source: "//@version=5\nindicator(\"Bob\")\nplot(close)" })).json() as { id: string };
  const bobPane = await call(bob.cookie, "PUT", "/api/chart-state/panes/p1",
    { pine: [{ key: "ind_bob", scriptId: bobScript.id, name: "Bob secret", source: "x", params: {}, visible: true }], baseVersion: 0 });
  assert.equal(bobPane.statusCode, 200, bobPane.body);

  type Made = Awaited<ReturnType<typeof createToken>>;
  let adaLook!: Made;
  let adaEdit!: Made;

  await t.test("creating a token asks for the password, returns it once, stores only its hash", async () => {
    stepUpLimiter.reset(ada.id);
    const bare = await call(ada.cookie, "POST", "/api/auth/ai-connections", { name: "Claude Code" });
    assert.equal(bare.statusCode, 400, bare.body);
    assert.equal((bare.json() as { code: string }).code, "step_up_required");
    stepUpLimiter.reset(ada.id);
    const wrong = await call(ada.cookie, "POST", "/api/auth/ai-connections",
      { name: "Claude Code", credential: { password: "nope" } });
    assert.equal(wrong.statusCode, 400);
    assert.equal((wrong.json() as { code: string }).code, "step_up_failed");
    const noSession = await call(null, "POST", "/api/auth/ai-connections", { name: "x", credential: { password: USER_PASSWORD } });
    assert.equal(noSession.statusCode, 401);

    adaLook = await createToken(ada.cookie, ada.id, "look");
    assert.match(adaLook.token, TOKEN);
    assert.equal(adaLook.backendDir, null, "an ordinary account is never shown the server's folder (F5), exactly like the owner below");
    assert.deepEqual(adaLook.scopes, ["market:read", "workspace:read", "scripts:read"]);

    const { rows } = await query<Record<string, unknown>>("SELECT * FROM ai_tokens WHERE id = $1", [adaLook.id]);
    assert.equal(rows[0]!.token_hash, createHash("sha256").update(adaLook.token).digest("hex"));
    assert.ok(!JSON.stringify(rows).includes(adaLook.token), "the token itself is not stored");

    const list = await call(ada.cookie, "GET", "/api/auth/ai-connections");
    assert.equal(list.statusCode, 200);
    assert.ok(!list.body.includes(adaLook.token), "the list never shows the token again");
    const [first] = (list.json() as { connections: { id: string; status: string; lastUsedAt: string | null }[] }).connections;
    assert.deepEqual([first!.id, first!.status, first!.lastUsedAt], [adaLook.id, "active", null]);
  });

  await t.test("a bearer token acts as its own account and records use", async () => {
    const me = await bearer(adaLook.token, "GET", "/api/auth/ai-connections/current");
    assert.equal(me.statusCode, 200, me.body);
    const body = me.json() as { account: { id: string; role: string }; connection: { id: string; scopes: string[] } };
    assert.deepEqual([body.account.id, body.account.role, body.connection.id], [ada.id, "user", adaLook.id]);
    assert.equal(me.headers["set-cookie"], undefined, "a token request never gets a session cookie");
    const { rows } = await query<{ last_used_at: Date | null }>("SELECT last_used_at FROM ai_tokens WHERE id = $1", [adaLook.id]);
    assert.ok(rows[0]!.last_used_at, "last use recorded");
    assert.equal((await bearer(adaLook.token, "GET", "/api/layouts")).statusCode, 200);
    assert.equal((await bearer(adaLook.token, "GET", "/api/pine")).statusCode, 200);
  });

  await t.test("a Look-only token cannot write", async () => {
    const pane = await bearer(adaLook.token, "PUT", "/api/chart-state/panes/p1", { pine: [], baseVersion: 0 });
    assert.equal(pane.statusCode, 403, pane.body);
    assert.deepEqual([(pane.json() as { code: string }).code, (pane.json() as { scope: string }).scope],
      ["scope_missing", "workspace:write"]);
    const script = await bearer(adaLook.token, "POST", "/api/pine", { name: "x", source: "//@version=5\nindicator(\"x\")" });
    assert.equal(script.statusCode, 403);
    assert.equal((script.json() as { scope: string }).scope, "scripts:write");
    const compile = await bearer(adaLook.token, "POST", "/api/pine/compile", { source: "//@version=5\nindicator(\"x\")\nplot(close)" });
    assert.equal(compile.statusCode, 200, "checking a script is reading");
  });

  await t.test("user A's token cannot read or change user B's things, even with their ids", async () => {
    adaEdit = await createToken(ada.cookie, ada.id, "edit");
    assert.equal((await bearer(adaEdit.token, "GET", `/api/layouts/${bobLayout.id}`)).statusCode, 404);
    assert.equal((await bearer(adaEdit.token, "GET", `/api/pine/${bobScript.id}`)).statusCode, 404);
    const layouts = (await bearer(adaEdit.token, "GET", "/api/layouts")).json() as { id: string }[];
    assert.ok(!layouts.some((l) => l.id === bobLayout.id));
    const scripts = (await bearer(adaEdit.token, "GET", "/api/pine")).json() as { id: string }[];
    assert.ok(!scripts.some((s) => s.id === bobScript.id));
    const pane = (await bearer(adaEdit.token, "GET", "/api/chart-state/panes/p1")).json() as { version: number; pine: unknown[] };
    assert.deepEqual([pane.version, pane.pine.length], [0, 0], "Ada's own, empty pane, not Bob's");
    const write = await bearer(adaEdit.token, "PUT", "/api/chart-state/panes/p1", { pine: [], baseVersion: 1 });
    assert.equal(write.statusCode, 409, "Bob's version 1 is not Ada's row");
    const mine = await bearer(adaEdit.token, "PUT", "/api/chart-state/panes/p1",
      { pine: [{ key: "ind_ada", scriptId: null, name: "Ada", source: "y", params: {}, visible: true }], baseVersion: 0 });
    assert.equal(mine.statusCode, 200, mine.body);
    const bobAfter = (await call(bob.cookie, "GET", "/api/chart-state/panes/p1")).json() as { version: number; pine: { key: string }[] };
    assert.deepEqual([bobAfter.version, bobAfter.pine.map((s) => s.key)], [1, ["ind_bob"]], "Bob's pane untouched");
    // A user id in the body or query is never an owner.
    const saved = await bearer(adaEdit.token, "POST", `/api/pine?userId=${bob.id}`,
      { name: "Ada script", source: "//@version=5\nindicator(\"A\")\nplot(close)", base: null, userId: bob.id });
    assert.equal(saved.statusCode, 201);
    const bobScripts = (await call(bob.cookie, "GET", "/api/pine")).json() as { name: string }[];
    assert.ok(!bobScripts.some((s) => s.name === "Ada script"));
    // Naming Bob's script id and its current revision is still not an edit of it.
    const bobBefore = (await call(bob.cookie, "GET", `/api/pine/${bobScript.id}`)).json() as { name: string; revision: string };
    const takeover = await bearer(adaEdit.token, "POST", "/api/pine",
      { name: bobBefore.name, source: "//@version=5\nindicator(\"T\")\nplot(open)", base: { scriptId: bobScript.id, revision: bobBefore.revision } });
    assert.equal(takeover.statusCode, 409, takeover.body);
    assert.deepEqual((await call(bob.cookie, "GET", `/api/pine/${bobScript.id}`)).json(), bobBefore, "Bob's script untouched");
  });

  await t.test("a token is accepted only as a bearer header, never in a URL or with a bad shape", async () => {
    assert.equal((await call(null, "GET", `/api/layouts?token=${adaLook.token}`)).statusCode, 401);
    assert.equal((await call(null, "GET", `/api/layouts?access_token=${adaLook.token}`)).statusCode, 401);
    assert.equal((await bearer("tsk_short", "GET", "/api/layouts")).statusCode, 401);
    assert.equal((await bearer(`${adaLook.token}x`, "GET", "/api/layouts")).statusCode, 401);
    const bad = await bearer("tsk_" + "A".repeat(43), "GET", "/api/layouts");
    assert.equal(bad.statusCode, 401);
    assert.equal((bad.json() as { code: string }).code, "connection_invalid");
    // A bearer request with someone's cookie is still judged by the token alone.
    const mixed = await call(bob.cookie, "GET", "/api/auth/ai-connections/current", undefined,
      { authorization: `Bearer ${adaLook.token}` });
    assert.equal((mixed.json() as { account: { id: string } }).account.id, ada.id);
  });

  // The owner becomes a verified administrator.
  await setRole("boss@example.com", "admin");
  await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [boss.id]);
  forgetUser(boss.id);
  const bossCookie = await login("boss@example.com", USER_PASSWORD);
  const { rows: libRows } = await query<{ id: string }>(
    `INSERT INTO pine_scripts (name, source, kind, origin, builtin_version, builtin_hash) VALUES ('Library RSI', '//@version=5\nindicator("L")\nplot(close)', 'indicator', 'builtin', 'test', 'test') RETURNING id`);
  const libraryId = libRows[0]!.id;

  const ADMIN_ROUTES: [string, string][] = [
    ["GET", "/api/admin/members"], ["POST", `/api/admin/members/${ada.id}/role`],
    ["POST", "/api/manual-trading/orders"], ["POST", "/api/spot-execution/v1/orders"],
    ["POST", "/api/deployments"], ["POST", "/api/deployments/00000000-0000-0000-0000-000000000000/activate"],
    ["POST", "/api/shariah/assets/BTC/publications"], ["PUT", "/api/shariah/mode"], ["POST", "/api/shariah/review-results/import"],
    ["POST", "/api/ops/halt"], ["POST", "/api/bot/control/halt"], ["POST", "/api/admin/packages"],
    ["POST", "/api/auth/ai-connections"], ["GET", "/api/auth/ai-connections"],
    ["DELETE", `/api/auth/ai-connections/${adaLook.id}`], ["PATCH", `/api/auth/ai-connections/${adaLook.id}`],
    ["POST", "/api/auth/password"], ["POST", "/api/auth/logout-all"], ["POST", "/api/auth/2fa/setup"],
    ["GET", "/api/auth/me"], ["DELETE", "/api/auth/account"],
    ["PATCH", `/api/pine/${libraryId}`], ["DELETE", `/api/pine/${libraryId}`],
    ["POST", "/api/layouts/sync-deployments"], ["POST", "/api/symbols"],
    // MCP-03 left these out on purpose: deleting lists or layouts, bulk alert
    // actions, the admin's Backtest/Stress/recipe routes, other optimizer routes.
    ["DELETE", `/api/watchlists/${ada.id}`], ["DELETE", `/api/layouts/${ada.id}`], ["POST", "/api/layouts"],
    ["POST", "/api/ma-alerts/bulk"], ["POST", "/api/ma-alerts/bulk-edit"], ["GET", "/api/ma-alerts/events"],
    ["POST", "/api/backtests"], ["POST", "/api/stress"], ["GET", "/api/optimizer/recipes"],
    ["GET", "/api/alerts"], ["HEAD", "/api/layouts"],
    ["GET", "/api/no-such-route"],
  ];

  await t.test("the owner administrator's token reaches no admin, money, Shariah, member or security route", async () => {
    const owner = await createToken(bossCookie, boss.id, "edit");
    // OWNER17:ACCT-B: no per-role difference — with sign-in on, the server's folder is shown to no account.
    assert.equal(owner.backendDir, null, "the server's folder is shown to no signed-in account, the owner included (F5)");
    const me = (await bearer(owner.token, "GET", "/api/auth/ai-connections/current")).json() as { account: { role: string } };
    assert.equal(me.account.role, "admin", "whoami tells the truth about the account");
    for (const [method, url] of ADMIN_ROUTES) {
      const res = await bearer(owner.token, method, url, method === "GET" || method === "HEAD" || method === "DELETE" ? undefined : {});
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
      if (method !== "HEAD") assert.equal((res.json() as { code: string }).code, "not_available_to_ai", `${method} ${url}`);
    }
    const lib = (await call(bossCookie, "GET", `/api/pine/${libraryId}`)).json() as { source: string };
    assert.match(lib.source, /indicator\("L"\)/, "library unchanged");
    // OWNER17:PKG: the Members list is retired (410 for everyone); the audit log is an admin read that stays.
    assert.equal((await call(bossCookie, "GET", "/api/admin/audit")).statusCode, 200, "the owner's browser still can");
  });

  await t.test("every allowlisted route is a read or a write of the account's own chart or scripts", async () => {
    assert.deepEqual([...AI_ROUTES.keys()].sort(), [
      "GET /api/auth/ai-connections/current", "GET /api/chart-state/drawings/:symbol", "GET /api/chart-state/panes",
      "GET /api/chart-state/panes/:scope", "GET /api/layouts", "GET /api/layouts/:id", "GET /api/ma-alerts",
      "GET /api/market/v1/candles/:canonicalId", "GET /api/market/v1/instrument/:canonicalId", "GET /api/market/v1/search",
      "GET /api/pine", "GET /api/pine/:id", "GET /api/watchlists", "GET /readyz",
      "POST /api/pine", "POST /api/pine/compile", "PUT /api/chart-state/panes/:scope",
      // MCP-03, each behind an ability that is never part of a preset.
      "DELETE /api/ma-alerts/:id", "GET /api/optimizer/runs", "GET /api/optimizer/runs/:id",
      "GET /api/optimizer/runs/data-source", "GET /api/optimizer/runs/markets", "GET /api/optimizer/runs/strategies",
      "PATCH /api/layouts/:id", "PATCH /api/ma-alerts/:id", "PATCH /api/watchlists/:id",
      "POST /api/ma-alerts", "POST /api/optimizer/runs", "POST /api/optimizer/runs/:id/cancel",
      "POST /api/optimizer/runs/preview", "POST /api/pine/run", "POST /api/watchlists",
      "PUT /api/chart-state/drawings/:symbol",
      // OWNER17:CMP-06: an enrolled computer's three routes, behind `compute:device` alone
      // (never in a preset or an extra; given only by POST /api/compute/devices).
      "POST /api/compute/claim", "POST /api/compute/jobs/:id/heartbeat", "POST /api/compute/jobs/:id/result",
      // OWNER17:CMP-08: a computer being stopped hands back what it holds.
      "POST /api/compute/jobs/:id/release",
      // OWNER17:D1: the same computer follows a recipe run on its own Research service.
      "POST /api/compute/recipes/:id/heartbeat", "POST /api/compute/recipes/:id/result", "POST /api/compute/recipes/:id/release",
      // R23 S6: reads only — a market's open/closed calendar (market:read), the account's own research limits and
      // Stress analyses (research:read), and the Shariah gate's own answer (shariah:read, never Mode or approval).
      "GET /api/market/v1/session/:canonicalId", "GET /api/optimizer/runs/limits", "GET /api/stress/runs",
      "GET /api/stress/runs/:id", "GET /api/shariah/status",
      // R24: the chart's instrument views — public reference reads at the candles' own scope (market:read).
      "GET /api/market/v1/analysis/crypto/:canonicalId", "GET /api/market/v1/analysis/filings/:canonicalId",
      "GET /api/market/v1/derivatives/:canonicalId", "GET /api/market/v1/compare",
      // R25 §6: the analysis views' histories (Network, Ownership, Derivatives history) — same scope, GET only.
      "GET /api/market/v1/analysis/network/:canonicalId", "GET /api/market/v1/analysis/ownership/:canonicalId",
      "GET /api/market/v1/analysis/derivatives/:canonicalId",
      // R25 OR-E: the News view (market:read) and the account's own computers' status (research:read) — GET only.
      "GET /api/market/v1/analysis/news/:canonicalId", "GET /api/compute/devices",
      // R26-D6: the account's KEPT recipe results (research:read) — GET only, no controller call, no write.
      "GET /api/research/optimize/kept", "GET /api/research/optimize/kept/:id",
    ].sort());
    for (const [key, scope] of AI_ROUTES) {
      if (!key.startsWith("GET ") && scope !== null) {
        assert.ok(!["market:read", "workspace:read", "scripts:read"].includes(scope) || key === "POST /api/pine/compile",
          `${key} is a write or a run, so it needs more than a Look-only scope`);
      }
    }
  });

  await t.test("existing connections gain nothing: the new abilities need a new, explicitly ticked connection (MCP-03)", async () => {
    // Every route MCP-03 added, as an "edit" connection (made the MCP-01 way) sees it.
    const NEW_ROUTES: [string, string, string][] = [
      ["PUT", "/api/chart-state/drawings/BTCUSDT", "drawings:write"], ["PATCH", `/api/layouts/${bobLayout.id}`, "layouts:write"],
      ["POST", "/api/watchlists", "watchlists:write"], ["PATCH", `/api/watchlists/${bobLayout.id}`, "watchlists:write"],
      ["POST", "/api/ma-alerts", "alerts:write"], ["PATCH", `/api/ma-alerts/${bobLayout.id}`, "alerts:write"],
      ["DELETE", `/api/ma-alerts/${bobLayout.id}`, "alerts:write"],
      ["GET", "/api/optimizer/runs", "research:read"], ["GET", `/api/optimizer/runs/${bobLayout.id}`, "research:read"],
      ["GET", "/api/optimizer/runs/strategies", "research:read"], ["GET", "/api/optimizer/runs/data-source", "research:read"],
      ["GET", "/api/optimizer/runs/markets", "research:read"],
      ["POST", "/api/optimizer/runs/preview", "research:run"], ["POST", "/api/optimizer/runs", "research:run"],
      ["POST", `/api/optimizer/runs/${bobLayout.id}/cancel`, "research:run"], ["POST", "/api/pine/run", "research:run"],
    ];
    for (const made of [adaLook, adaEdit]) {
      assert.ok(made.scopes.every((s) => ["market:read", "workspace:read", "scripts:read", "workspace:write", "scripts:write"].includes(s)));
      for (const [method, url, scope] of NEW_ROUTES) {
        const res = await bearer(made.token, method, url, method === "GET" || method === "DELETE" ? undefined : {});
        assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
        assert.deepEqual([(res.json() as { code: string }).code, (res.json() as { scope: string }).scope],
          ["scope_missing", scope], `${method} ${url}`);
      }
    }
    // The abilities are listed in plain words for the Profile page.
    const abilities = (await call(ada.cookie, "GET", "/api/auth/ai-connections/abilities")).json() as
      { extra: { scope: string; label: string; help: string; needs: string[] }[] };
    assert.deepEqual(abilities.extra.map((a) => a.scope),
      ["drawings:write", "layouts:write", "watchlists:write", "alerts:write", "research:read", "research:run", "shariah:read"]);
    assert.ok(abilities.extra.every((a) => a.label.length > 0 && a.help.length > 20));
    assert.deepEqual(abilities.extra.find((a) => a.scope === "research:run")!.needs, ["research:read"]);
    // A token cannot list, widen or mint anything.
    assert.equal((await bearer(adaEdit.token, "GET", "/api/auth/ai-connections/abilities")).statusCode, 403);

    // Ticking an ability needs the same fresh confirmation as any connection.
    stepUpLimiter.reset(ada.id);
    const noPassword = await call(ada.cookie, "POST", "/api/auth/ai-connections",
      { name: "x", access: "look", extra: ["alerts:write"] });
    assert.equal((noPassword.json() as { code: string }).code, "step_up_required", noPassword.body);
    for (const extra of [["orders:write"], "alerts:write", ["workspace:write"], ["admin"]]) {
      stepUpLimiter.reset(ada.id);
      const bad = await call(ada.cookie, "POST", "/api/auth/ai-connections",
        { name: "x", access: "look", extra, credential: { password: USER_PASSWORD } });
      assert.equal(bad.statusCode, 400, `${JSON.stringify(extra)}: ${bad.body}`);
    }
    stepUpLimiter.reset(ada.id);
    const made = await call(ada.cookie, "POST", "/api/auth/ai-connections",
      { name: "Research", access: "look", extra: ["research:run"], credential: { password: USER_PASSWORD } });
    assert.equal(made.statusCode, 201, made.body);
    const { token, connection } = made.json() as { token: string; connection: { id: string; scopes: string[] } };
    assert.deepEqual(connection.scopes, ["market:read", "workspace:read", "scripts:read", "research:read", "research:run"],
      "running research brings reading its results, and nothing else");
    assert.equal((await bearer(token, "GET", "/api/optimizer/runs")).statusCode, 200);
    assert.equal((await bearer(token, "POST", "/api/watchlists", { name: "no" })).statusCode, 403);
    assert.equal((await bearer(token, "PUT", "/api/chart-state/panes/p1", { pine: [], baseVersion: 0 })).statusCode, 403);
    assert.equal((await call(ada.cookie, "DELETE", `/api/auth/ai-connections/${connection.id}`)).statusCode, 200);
    // The table itself refuses a scope outside the list (migration 069's CHECK).
    await assert.rejects(query("UPDATE ai_tokens SET scopes = array_append(scopes, 'orders:write') WHERE id = $1", [adaEdit.id]));
  });

  await t.test("promotion and demotion end the account's tokens; a promoted admin's new token is still deny-by-default", async () => {
    // OWNER17:PKG: roles change through the audited maintenance command (the Members page is retired).
    assert.equal((await setRole("ada@example.com", "admin")).status, "changed");
    forgetUser(ada.id);
    assert.equal((await bearer(adaEdit.token, "GET", "/api/layouts")).statusCode, 401, "role change ended the token");
    const adaAdminCookie = await login("ada@example.com", USER_PASSWORD);
    const adminToken = await createToken(adaAdminCookie, ada.id, "edit");
    for (const [method, url] of ADMIN_ROUTES.slice(0, 12)) {
      assert.equal((await bearer(adminToken.token, method, url, method === "GET" ? undefined : {})).statusCode, 403, `${method} ${url}`);
    }
    assert.equal((await setRole("ada@example.com", "user")).status, "changed");
    forgetUser(ada.id);
    assert.equal((await bearer(adminToken.token, "GET", "/api/layouts")).statusCode, 401, "demotion ended it at once");
    const listed = (await call(await login("ada@example.com", USER_PASSWORD), "GET", "/api/auth/ai-connections")).json() as
      { connections: { id: string; status: string }[] };
    assert.equal(listed.connections.find((c) => c.id === adminToken.id)!.status, "ended");
  });

  await t.test("revocation and expiry apply to the very next request; nobody else can revoke", async () => {
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    const token = await createToken(adaCookie, ada.id, "look");
    assert.equal((await call(bob.cookie, "DELETE", `/api/auth/ai-connections/${token.id}`)).statusCode, 404, "not Bob's");
    assert.equal((await call(bob.cookie, "PATCH", `/api/auth/ai-connections/${token.id}`, { name: "mine" })).statusCode, 404);
    assert.equal((await bearer(token.token, "GET", "/api/layouts")).statusCode, 200);
    assert.equal((await call(adaCookie, "PATCH", `/api/auth/ai-connections/${token.id}`, { name: "Codex" })).statusCode, 200);
    assert.equal((await call(adaCookie, "DELETE", `/api/auth/ai-connections/${token.id}`)).statusCode, 200);
    assert.equal((await bearer(token.token, "GET", "/api/layouts")).statusCode, 401, "revoked");

    const expiring = await createToken(adaCookie, ada.id, "look");
    await query("UPDATE ai_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1",
      [expiring.id]);
    assert.equal((await bearer(expiring.token, "GET", "/api/layouts")).statusCode, 401, "expired");

    const ended = await createToken(adaCookie, ada.id, "look");
    assert.equal((await call(adaCookie, "POST", "/api/auth/logout-all")).statusCode, 200);
    assert.equal((await bearer(ended.token, "GET", "/api/layouts")).statusCode, 401, "sign out everywhere ends it");
  });

  await t.test("an account with no password or two-factor must turn on two-factor before making a token (F4)", async () => {
    const carol = await signupAs("carol@example.com");
    await query("UPDATE users SET password_hash = NULL WHERE id = $1", [carol.id]);
    forgetUser(carol.id);
    stepUpLimiter.reset(carol.id);
    const res = await call(carol.cookie, "POST", "/api/auth/ai-connections", { name: "Claude Code" });
    assert.equal(res.statusCode, 403, res.body);
    const body = res.json() as { code: string; error: string };
    assert.equal(body.code, "step_up_unavailable");
    assert.match(body.error, /Turn on two-factor sign-in/);
    const { rows } = await query<{ n: string }>("SELECT count(*) AS n FROM ai_tokens WHERE user_id = $1", [carol.id]);
    assert.equal(Number(rows[0]!.n), 0);
  });

  await t.test("unknown bearer keys from one address are throttled; a working key never is (F2, R2)", async () => {
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    const good = await createToken(adaCookie, ada.id, "look");
    const raw = (token: string) => app.inject({ method: "GET", url: "/api/layouts", headers: { authorization: `Bearer ${token}` } });
    bearerFailureLimiter.reset("127.0.0.1");
    try {
      for (let i = 0; i < 20; i++) assert.equal((await raw(`tsk_${String(i).padStart(43, "Z")}`)).statusCode, 401);
      const limited = await raw(`tsk_${"Y".repeat(43)}`);
      assert.equal(limited.statusCode, 429, limited.body);
      assert.ok(Number(limited.headers["retry-after"]) >= 1);
      assert.equal((await raw(good.token)).statusCode, 200, "a working key from the same address still works");
      assert.equal((await raw(`tsk_${"X".repeat(43)}`)).statusCode, 429, "and the junk is still refused");
    } finally {
      bearerFailureLimiter.reset("127.0.0.1");
    }
  });

  await t.test("browser sessions behave as before", async () => {
    const bobAgain = await login("bob@example.com", USER_PASSWORD);
    assert.equal((await call(bobAgain, "GET", "/api/layouts")).statusCode, 200);
    // OWNER17 ACCT-C: automations are every account's own (an empty body is a 400, not the gate's 403);
    // an installation control stays the operator's.
    assert.equal((await call(bobAgain, "POST", "/api/deployments", {})).statusCode, 400, "ordinary account, own automations");
    assert.equal((await call(bobAgain, "POST", "/api/ops/halt", {})).statusCode, 403, "ordinary account, installation control");
    assert.equal((await call(null, "GET", "/api/layouts")).statusCode, 401);
    const basic = await call(bobAgain, "GET", "/api/layouts", undefined, { authorization: "Basic Ym9iOnBhc3M=" });
    assert.equal(basic.statusCode, 200, "a non-bearer Authorization header leaves the cookie path alone");
    assert.equal((await call(bossCookie, "GET", "/api/admin/audit")).statusCode, 200);
  });

  await t.test("at most ten working connections", async () => {
    const adaCookie = await login("ada@example.com", USER_PASSWORD);
    const { rows } = await query<{ n: string }>(
      `SELECT count(*) AS n FROM ai_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.user_id = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND t.session_version = u.session_version`, [ada.id]);
    for (let i = Number(rows[0]!.n); i < 8; i++) await createToken(adaCookie, ada.id, "look");
    // F3: parallel creates queue on the account row; exactly two of four fit.
    stepUpLimiter.reset(ada.id);
    const racing = await Promise.all([0, 1, 2, 3].map((i) => app.inject({ method: "POST", url: "/api/auth/ai-connections",
      headers: { cookie: adaCookie }, payload: { name: `race ${i}`, credential: { password: USER_PASSWORD } } })));
    assert.deepEqual(racing.map((r) => r.statusCode).sort(), [201, 201, 409, 409], racing.map((r) => r.body).join("\n"));
    const after = await query<{ n: string }>(
      `SELECT count(*) AS n FROM ai_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.user_id = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND t.session_version = u.session_version`, [ada.id]);
    assert.equal(Number(after.rows[0]!.n), 10);
    stepUpLimiter.reset(ada.id);
    const res = await call(adaCookie, "POST", "/api/auth/ai-connections", { name: "eleventh", credential: { password: USER_PASSWORD } });
    assert.equal(res.statusCode, 409);
  });
});
