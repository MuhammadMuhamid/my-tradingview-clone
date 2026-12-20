/**
 * R21 item 8 — an account's personal halt / entries pause now also covers its
 * OWN automations' deliveries (3Commas, custom webhooks): the Platform half of
 * the same switch, through the real API, session gate and step-up against a
 * real PostgreSQL and the fake Bot. Nothing is delivered anywhere.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_acct_automation`;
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

const SECRET = "acct-automation-db-test-secret-0123456789ab";
const ADMIN_PASSWORD = "owner password";
const FRIEND_PASSWORD = "correct horse battery";
let seq = 0;
const rid = (label = "acc") => `${label}_${Date.now().toString(36)}_${(seq += 1).toString().padStart(6, "0")}`;

test("personal controls for the account's own automations' deliveries", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { totpCode, totpStepAt } = await import("../src/security/twoFactor");
  const { hashPassword } = await import("../src/security/session");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  const { listAdminAudit } = await import("../src/repositories/adminAudit");
  const liveSafety = await import("../src/repositories/liveSafety");
  const { evaluateAccountAutomation } = await import("../src/engine/riskControls");
  const { deploymentRoutes } = await import("../src/api/routes/deployments");
  const { resetBotControlStateForTests } = await import("../src/api/routes/botControl");
  const { FakeBot } = await import("./support/fakeBot");
  const { initialRuntimeState } = await import("../src/types/deployments");
  const Fastify = (await import("fastify")).default;
  after(() => closePool());
  await migrate();

  const bot = new FakeBot(SECRET);
  await bot.start();
  t.after(() => bot.stop());
  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    adminUsername: config.adminUsername, adminPasswordHash: config.adminPasswordHash,
    manualTradingBotUrl: config.manualTradingBotUrl, manualTradingHmacSecret: config.manualTradingHmacSecret,
    liveTestEnabled: config.liveTestEnabled, emailFrom: config.emailFrom,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "acct-automation-test-session-secret-00000000", allowSignups: true,
    adminUsername: "owner", adminPasswordHash: hashPassword(ADMIN_PASSWORD), emailFrom: "",
    manualTradingBotUrl: bot.url, manualTradingHmacSecret: SECRET,
  });
  t.after(() => Object.assign(config, previous));

  const app = buildServer(() => ({} as never));
  t.after(() => app.close());
  type Res = { headers: Record<string, unknown> };
  const session = (res: Res) => {
    const found = ([res.headers["set-cookie"]].flat().filter(Boolean) as string[])
      .map((c) => /^srtrend_session=([^;]+)/.exec(c)?.[1]).find(Boolean);
    return found ? `srtrend_session=${found}` : null;
  };
  const call = (cookie: string | null, method: string, url: string, payload?: object) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) });
  };
  let admin = session(await call(null, "POST", "/api/auth/login", { username: "owner", password: ADMIN_PASSWORD }))!;
  const friend = session(await call(null, "POST", "/api/auth/signup", { email: "friend@example.com", password: FRIEND_PASSWORD }))!;
  const friendId = (await call(friend, "GET", "/api/auth/me")).json().user.id as string;
  assert.match(friendId, /^[0-9a-f-]{36}$/);
  const halt = (cookie: string, password: string, reason = "taking a break") =>
    call(cookie, "POST", "/api/bot/account/halt", { requestId: rid("halt"), halted: true, reason, credential: { password } });
  const pause = (cookie: string, password: string) =>
    call(cookie, "POST", "/api/bot/account/entries", { requestId: rid("pause"), paused: true, reason: "news risk", credential: { password } });
  const own = (account: string) => liveSafety.getAccountAutomationControls(account);
  const installation = async () => (await query<{ trading_halted: boolean; entries_paused: boolean }>(
    "SELECT trading_halted, entries_paused FROM risk_controls WHERE id = 1")).rows[0];

  await t.test("halting: the Platform half covers only this account's deliveries, then the Bot half; both answered; audited", async () => {
    bot.reset();
    resetBotControlStateForTests();
    const res = await halt(friend, FRIEND_PASSWORD);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { platform: Record<string, unknown>; bot: Record<string, unknown> };
    assert.deepEqual([body.platform.scope, body.platform.halted, body.platform.changed, body.platform.reason],
      ["automation_deliveries", true, true, "taking a break"]);
    assert.deepEqual([body.bot.httpStatus, body.bot.status], [200, "succeeded"]);
    assert.equal(bot.accountSwitches.get(friendId)?.halted, true, "the Bot half was sent for this account");
    assert.equal((await own(friendId)).halted, true);
    assert.equal((await own(ADMIN_USER_ID)).halted, false, "another account is untouched");
    assert.deepEqual(await installation(), { trading_halted: false, entries_paused: false }, "the installation row is untouched");
    // What the live runner reads before every emission, per automation owner.
    const friendRead = await liveSafety.getRiskLimitsForAccount(friendId);
    assert.equal(friendRead.limits.tradingHalted, false);
    assert.deepEqual([evaluateAccountAutomation(friendRead.account, "buy").allowed,
      evaluateAccountAutomation(friendRead.account, "sell").allowed], [false, false]);
    const ownerRead = await liveSafety.getRiskLimitsForAccount(ADMIN_USER_ID);
    assert.equal(evaluateAccountAutomation(ownerRead.account, "buy").allowed, true);
    const audit = (await listAdminAudit("platform.account_automations_", 5))[0]!;
    assert.deepEqual([audit.action, audit.actor, audit.target, audit.detail.changed, audit.detail.reason],
      ["platform.account_automations_halted", friendId, `account:${friendId}`, true, "taking a break"]);
    // Target state: halting again changes nothing and keeps the first reason.
    const again = await halt(friend, FRIEND_PASSWORD, "another reason");
    assert.deepEqual([again.json().platform.changed, again.json().platform.reason], [false, "taking a break"]);
  });

  await t.test("status: the account's own deliveries switches beside the Bot's, never another account's", async () => {
    const mine = await call(friend, "GET", "/api/bot/account/status");
    assert.equal(mine.statusCode, 200, mine.body);
    assert.deepEqual([mine.json().automationDeliveries.halted, mine.json().automationDeliveries.haltedReason],
      [true, "taking a break"]);
    assert.equal(mine.json().personal.halted, true);
    const owners = await call(admin, "GET", "/api/bot/account/status");
    assert.equal(owners.json().automationDeliveries.halted, false);
  });

  await t.test("pause: entries held, exits still sent; independent of the halt; installation untouched", async () => {
    const res = await pause(admin, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual([res.json().platform.paused, res.json().platform.changed], [true, true]);
    const read = await liveSafety.getRiskLimitsForAccount(ADMIN_USER_ID);
    assert.deepEqual([read.account.halted, read.account.entriesPaused], [false, true]);
    assert.equal(evaluateAccountAutomation(read.account, "buy").allowed, false);
    assert.equal(evaluateAccountAutomation(read.account, "sell").allowed, true, "an exit is never paused");
    assert.equal((await own(friendId)).entriesPaused, false);
    assert.deepEqual(await installation(), { trading_halted: false, entries_paused: false });
  });

  await t.test("no Bot channel: the Platform half still applies; the Bot half says it was not sent", async () => {
    config.manualTradingBotUrl = "";
    try {
      bot.reset();
      const res = await call(friend, "POST", "/api/bot/account/entries",
        { requestId: rid("nochan"), paused: true, reason: "no bot here", credential: { password: FRIEND_PASSWORD } });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual([res.json().platform.paused, res.json().bot.httpStatus, res.json().bot.code],
        [true, 503, "bot_channel_not_configured"]);
      assert.equal(bot.requests.length, 0);
      assert.equal((await own(friendId)).entriesPaused, true);
      // Review MEDIUM-1: the status read still carries the Platform half, beside the Bot's own failure.
      const status = await call(friend, "GET", "/api/bot/account/status");
      assert.notEqual(status.statusCode, 200, "the Bot half is not pretended");
      assert.equal(typeof status.json().code, "string");
      assert.deepEqual([status.json().automationDeliveries.halted, status.json().automationDeliveries.entriesPaused],
        [true, true]);
    } finally { config.manualTradingBotUrl = bot.url; }
  });

  await t.test("a deployment test-signal BUY is refused for a halted account; a SELL is not refused by it", async () => {
    config.liveTestEnabled = true;
    try {
      const routes = Fastify({ logger: false });
      routes.decorateRequest("user", null);
      routes.addHook("onRequest", async (req) => { req.user = { id: friendId, role: "user", sessionVersion: 1 }; });
      const dep = { id: "11111111-1111-4111-8111-111111111111", strategyId: 1, configId: null, symbol: "BTCUSDT",
        timeframe: "1m", params: {}, status: "paused", delivery: "custom", webhookUrl: "https://example.com/hook",
        secret: "fixture", botUuid: null, buyQuoteQty: 10, runtimeState: initialRuntimeState(), lastBarTime: null,
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", ownerUserId: friendId };
      await routes.register(deploymentRoutes(() => ({} as never), {
        getDeployment: async () => dep as never, riskLimits: async () => ({ tradingHalted: false, haltedReason: null }),
        shariah: { readMode: async () => "off" as const, lookupBaseAsset: async () => null },
      }));
      const url = `/api/deployments/${dep.id}/test-signal`;
      const buy = await routes.inject({ method: "POST", url, payload: { action: "buy", confirmation: "LIVE_TEST" } });
      assert.deepEqual([buy.statusCode, buy.json().code], [409, "account_halted"], buy.body);
      const sell = await routes.inject({ method: "POST", url, payload: { action: "sell", confirmation: "LIVE_TEST" } });
      assert.notEqual(sell.json().code, "account_halted");
      await routes.close();
    } finally { config.liveTestEnabled = false; }
  });

  // ── two-factor on: resuming (risk-increasing) needs a code and is recorded first ─────────
  const setup = await call(admin, "POST", "/api/auth/2fa/setup", { password: ADMIN_PASSWORD });
  const secret = (setup.json() as { secret: string }).secret;
  const enabled = await call(admin, "POST", "/api/auth/2fa/enable", { code: totpCode(secret, totpStepAt(Date.now())) });
  assert.equal(enabled.statusCode, 200, enabled.body);
  admin = session(enabled)!;
  const freshCode = async () => {
    await query("UPDATE users SET totp_last_step = 0 WHERE id = $1", [ADMIN_USER_ID]);
    stepUpLimiter.reset(ADMIN_USER_ID);
    return totpCode(secret, totpStepAt(Date.now()));
  };
  const resumeEntries = async (requestId = rid("resume")) => call(admin, "POST", "/api/bot/account/entries",
    { requestId, paused: false, credential: { code: await freshCode() } });

  await t.test("resume is recorded before it takes effect: audit down → 503, still paused, nothing sent", async () => {
    bot.reset();
    const pw = await call(admin, "POST", "/api/bot/account/entries",
      { requestId: rid("pw"), paused: false, credential: { password: ADMIN_PASSWORD } });
    assert.deepEqual([pw.statusCode, pw.json().code], [400, "step_up_required"], "resuming is not a password action");
    await query(`CREATE FUNCTION r21_refuse_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit down'; END; $$ LANGUAGE plpgsql`);
    await query("CREATE TRIGGER r21_block BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION r21_refuse_audit()");
    try {
      const res = await resumeEntries();
      assert.deepEqual([res.statusCode, res.json().code], [503, "audit_unavailable"], res.body);
      assert.equal((await own(ADMIN_USER_ID)).entriesPaused, true);
      assert.equal(bot.commandRequests().length, 0);
    } finally {
      await query("DROP TRIGGER r21_block ON admin_audit");
      await query("DROP FUNCTION r21_refuse_audit()");
    }
    const ok = await resumeEntries();
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual([ok.json().platform.paused, ok.json().platform.changed], [false, true]);
    assert.equal((await own(ADMIN_USER_ID)).entriesPaused, false);
    assert.equal((await own(friendId)).halted, true, "the other account's halt is untouched");
    const actions = (await listAdminAudit("platform.account_entries_", 3)).map((r) => r.action);
    assert.deepEqual(actions.slice(0, 2).sort(),
      ["platform.account_entries_resumed", "platform.account_entries_resumed.requested"]);
  });

  await t.test("deleting the account deletes its switches", async () => {
    await query("DELETE FROM users WHERE id = $1", [friendId]);
    const { rows } = await query("SELECT 1 FROM account_automation_controls WHERE user_id = $1", [friendId]);
    assert.equal(rows.length, 0);
  });
});
