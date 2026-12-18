/**
 * OWNER17:ACCT-E — deleting an account that trades, through the real API,
 * session gate and step-up, against a real PostgreSQL and the fake Bot.
 *
 *   - refused (409 `trading_open`, before any credential is asked) while the
 *     account has a package-linked automation, a live-delivery automation in a
 *     position, an unresolved signal, or anything the Execution Bot reports
 *     (open positions, working orders...); refused when the Bot gives no
 *     definite answer; nothing is closed or cancelled for it;
 *   - once clear: the Bot is asked to retire the account (signed, with the
 *     user's own step-up method), every automation is stopped, its webhook
 *     secret and 3Commas bot id are removed, it is marked `owner_deleted_at`
 *     and can never be listed, claimed (one by one or in bulk), started or
 *     shown in the Journal by any account — the installation owner included;
 *     the stored Bot webhook secrets go; sessions, step-up grants, AI/MCP and
 *     compute-device tokens go with the users row;
 *   - the other account is unaffected.
 *   - personal risk limits relay: `PATCH /api/bot/account/risk-limits` is
 *     signed for the caller, fresh step-up, and validated.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_acct_delete_trading`;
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

const SECRET = "acct-delete-trading-test-secret-0123456789ab";
const ADMIN_PASSWORD = "owner password";
const PASSWORD = "correct horse battery";

test("account deletion with trading (ACCT-E)", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { hashPassword } = await import("../src/security/session");
  const { totpCode, totpStepAt } = await import("../src/security/twoFactor");
  const { ADMIN_USER_ID } = await import("../src/repositories/users");
  const { encryptSecret } = await import("../src/security/secrets");
  const deploymentRepo = await import("../src/repositories/deployments");
  const liveSafety = await import("../src/repositories/liveSafety");
  const { deletionSeams } = await import("../src/repositories/accountDeletion");
  const { pool } = await import("../src/db/pool");
  const { resetBotControlStateForTests } = await import("../src/api/routes/botControl");
  const { FakeBot } = await import("./support/fakeBot");
  after(() => closePool());
  await migrate();

  const bot = new FakeBot(SECRET);
  await bot.start();
  t.after(() => bot.stop());
  const previous = {
    authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, publicBaseUrl: config.publicBaseUrl, adminUsername: config.adminUsername,
    adminPasswordHash: config.adminPasswordHash, manualTradingBotUrl: config.manualTradingBotUrl,
    manualTradingHmacSecret: config.manualTradingHmacSecret,
  };
  Object.assign(config, {
    authEnabled: true, sessionSecret: "acct-delete-trading-session-secret-0000000", allowSignups: true,
    emailFrom: "no-reply@example.test", publicBaseUrl: "https://app.example.test",
    adminUsername: "owner", adminPasswordHash: hashPassword(ADMIN_PASSWORD),
    manualTradingBotUrl: bot.url, manualTradingHmacSecret: SECRET,
  });
  t.after(() => { Object.assign(config, previous); useEmailTransportForTests(null); });
  useEmailTransportForTests(async () => {});
  const app = buildServer(() => ({} as never));
  t.after(() => app.close());

  type Res = { headers: Record<string, unknown> };
  const session = (res: Res) => ([res.headers["set-cookie"]].flat().filter(Boolean) as string[])
    .map((c) => /^srtrend_session=([^;]+)/.exec(c)?.[1]).filter(Boolean).map((v) => `srtrend_session=${v}`)[0] ?? null;
  const call = (cookie: string | null, method: string, url: string, payload?: object, headers: Record<string, string> = {}) => {
    loginLimiter.reset("127.0.0.1");
    return app.inject({ method: method as "POST", url, headers: { ...headers, ...(cookie ? { cookie } : {}) },
      ...(payload ? { payload } : {}) });
  };
  const signUp = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    return { cookie: session(res)!, id: (res.json() as { user: { id: string } }).user.id };
  };
  const del = (cookie: string, password = PASSWORD) => {
    stepUpLimiter.reset("127.0.0.1");
    return call(cookie, "DELETE", "/api/auth/account", { confirm: "DELETE", credential: { password } });
  };
  const exists = async (id: string) => (await query("SELECT 1 FROM users WHERE id = $1", [id])).rowCount === 1;
  const count = async (sql: string, params: unknown[]) => Number((await query<{ n: string }>(sql, params)).rows[0]!.n);

  await query("INSERT INTO symbols (symbol, base_asset, quote_asset) VALUES ('BTCUSDT','BTC','USDT') ON CONFLICT DO NOTHING");
  const strategy = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
  const automation = async (owner: string, delivery: string, status = "active", botId: string | null = null) =>
    (await query<{ id: string }>(
      `INSERT INTO deployments (strategy_id, symbol, timeframe, params, delivery, webhook_url, secret, bot_uuid,
         status, owner_user_id, bot_id)
       VALUES ($1, 'BTCUSDT', '1h', '{}', $2, 'https://hooks.example.test/x', $3, $4, $5, $6, $7) RETURNING id`,
      [strategy, delivery, encryptSecret("webhook-secret-value"), delivery === "3commas" ? encryptSecret("3c-bot") : null,
        status, owner, botId])).rows[0]!.id;
  const setPosition = (id: string, position: "long" | "flat") =>
    query("UPDATE deployments SET runtime_state = jsonb_set(runtime_state, '{position}', to_jsonb($2::text)) WHERE id = $1",
      [id, position]);

  const ownerLogin = await call(null, "POST", "/api/auth/login", { username: "owner", password: ADMIN_PASSWORD });
  assert.equal(ownerLogin.statusCode, 200, ownerLogin.body);
  const owner = session(ownerLogin)!;
  const friend = await signUp("trader@example.com");
  const other = await signUp("other@example.com");

  // The friend's world: two automations (one at 3Commas), a stored Bot webhook secret, an AI and a device token.
  const FRIEND_BOT = "0f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a41";
  const viaBot = await automation(friend.id, "custom", "active", FRIEND_BOT);
  const via3c = await automation(friend.id, "3commas", "paused");
  const otherDep = await automation(other.id, "custom", "active");
  await query("INSERT INTO bot_webhook_secrets (bot_id, secret_enc) VALUES ($1, 'enc:x'), ('unrelated-bot', 'enc:y')", [FRIEND_BOT]);
  for (const [name, scopes] of [["Claude Code", ["market:read"]], ["My Mac", ["compute:device"]]] as const) {
    await query(`INSERT INTO ai_tokens (user_id, name, token_hash, scopes, session_version, expires_at)
                 SELECT id, $2, $3, $4::text[], session_version, now() + interval '1 day' FROM users WHERE id = $1`,
      [friend.id, name, `hash-${name}`, scopes]);
  }
  bot.accountBotIds.set(friend.id, [FRIEND_BOT]);

  await t.test("refused while a 3Commas automation tracks a position, a signal is unresolved or a package holds an automation", async () => {
    await setPosition(via3c, "long");
    let res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { code: string; error: string; blockers: { code: string }[] };
    assert.equal(body.code, "trading_open");
    assert.deepEqual(body.blockers.map((b) => b.code), ["automation_in_position"]);
    assert.match(body.error, /3Commas or a webhook are tracking an open position/);
    await setPosition(via3c, "flat");

    const intent = (await query<{ id: string }>(`INSERT INTO order_intents (deployment_id, dedupe_key, action, bar_time)
      VALUES ($1, 'L-1', 'buy', now()) RETURNING id`, [viaBot])).rows[0]!.id;
    res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["signal_unresolved"]);
    await query("UPDATE order_intents SET state = 'delivered', resolved_at = now() WHERE id = $1", [intent]);

    // Recheck R2: a BUY sent moments ago may not be recorded as a position yet (delivery, then runtime save).
    const sent = (await query<{ id: string }>(`INSERT INTO alerts (deployment_id, bar_time, action, market_position,
      trigger_price, payload, delivery_status) VALUES ($1, now(), 'buy', 'long', 100, '{}', 'sent') RETURNING id`,
      [via3c])).rows[0]!.id;
    res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["signal_unresolved"]);
    await query("UPDATE alerts SET fired_at = now() - interval '11 minutes' WHERE id = $1", [sent]);

    const pkg = (await query<{ id: string }>(`INSERT INTO packages (name, term, min_amount, trade_percent)
      VALUES ('Old pool', 'month', 0, 10) RETURNING id`)).rows[0]!.id;
    await query("INSERT INTO package_deployments (package_id, deployment_id) VALUES ($1, $2)", [pkg, via3c]);
    res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["package_automation"]);
    await query("DELETE FROM package_deployments WHERE deployment_id = $1", [via3c]);

    assert.equal(await exists(friend.id), true);
    assert.equal((await deploymentRepo.getDeployment(viaBot))?.status, "active", "nothing was stopped for a refusal");
    assert.equal(bot.requests.filter((r) => r.path.endsWith("/account/retire")).length, 0, "the Bot was never asked to retire");
  });

  await t.test("refused while the Execution Bot reports open positions, or gives no definite answer", async () => {
    bot.deletionBlockers.set(friend.id, [{ code: "open_positions", count: 1,
      message: "1 open position(s) on the Execution Bot. Close them yourself first." }]);
    let res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.match((res.json() as { error: string }).error, /open position\(s\) on the Execution Bot/);
    const check = bot.requests.find((r) => r.path.endsWith("/account/deletion-check"));
    assert.equal(check?.account, friend.id, "signed for the deleting account");
    bot.deletionBlockers.delete(friend.id);

    bot.replies.push({ status: 500, json: { error: "down" } });
    res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["bot_unconfirmed"]);
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE owner_user_id = $1 AND status = 'active'",
      [friend.id]), 1, "a refusal before the Bot was asked stops nothing");
    // Review M2 failure point 1 — clear at the check, refused at the retirement (it changed in between):
    // the automations were already stopped (step 1), and the answer says exactly that.
    bot.replies.push({}, { skipExecution: true, status: 409,
      json: { code: "account_not_clear", error: "a position opened meanwhile" } });
    res = await del(friend.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.match((res.json() as { error: string }).error,
      /automations were stopped first and stay stopped, and their webhook secret and 3Commas bot id were removed/);
    assert.equal(await exists(friend.id), true);
    assert.equal(bot.retiredAccounts.has(friend.id), false);
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE owner_user_id = $1 AND status = 'active'",
      [friend.id]), 0, "stopped before the Bot was asked");
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE owner_user_id = $1 AND secret IS NOT NULL",
      [friend.id]), 0);
  });

  await t.test("review M2: a lost Bot reply and a failed finish here are each said exactly, and asking again finishes", async () => {
    // Failure point 2: the Bot retired the account, but its reply was lost.
    const lost = await signUp("lost@example.com");
    await automation(lost.id, "3commas");
    bot.replies.push({}, { destroy: true });
    let res = await del(lost.cookie);
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual([res.json().code, res.json().stage], ["deletion_incomplete", "incomplete_bot_unknown"]);
    assert.match(res.json().error, /NOT deleted\. Ask again to finish/);
    assert.equal(await exists(lost.id), true);
    assert.equal(bot.retiredAccounts.has(lost.id), true, "the Bot did run it");
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE owner_user_id = $1 AND status = 'active'",
      [lost.id]), 0, "nothing can be emitted for it meanwhile");
    res = await del(lost.cookie);
    assert.equal(res.statusCode, 200, `asking again finishes: ${res.body}`);
    assert.equal(await exists(lost.id), false);

    // Failure point 3: the Bot retired it, then the Platform's own finish failed (and rolled back).
    const failing = await signUp("failing@example.com");
    const dep = await automation(failing.id, "custom");
    deletionSeams.afterBotRetire = async () => { throw new Error("simulated commit failure"); };
    try {
      res = await del(failing.cookie);
    } finally {
      deletionSeams.afterBotRetire = undefined;
    }
    assert.equal(res.statusCode, 503, res.body);
    assert.deepEqual([res.json().code, res.json().stage], ["deletion_incomplete", "incomplete_bot_retired"]);
    assert.match(res.json().error, /Execution Bot retired this account .*Your account still exists/);
    assert.equal(await exists(failing.id), true);
    assert.equal((await deploymentRepo.getDeployment(dep))?.status, "stopped", "step 1 stays committed");
    res = await del(failing.cookie);
    assert.equal(res.statusCode, 200, `asking again finishes: ${res.body}`);
    assert.equal(await exists(failing.id), false);
    assert.ok((await deploymentRepo.getDeployment(dep))?.ownerDeletedAt);
  });

  await t.test("review M1: a signal evaluated before deletion's lock is never claimed or sent after it", async () => {
    const racer = await signUp("racer@example.com");
    const custom = await automation(racer.id, "custom");
    const threeC = await automation(racer.id, "3commas");
    // Deletion's step 1 holds the automations, stops them, and commits while the runner waits.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM deployments WHERE owner_user_id = $1 FOR UPDATE", [racer.id]);
      const claim = liveSafety.claimIntentWhileActive({ deploymentId: custom, dedupeKey: "L-race", action: "buy",
        barTime: Date.now() });
      const unclaimed = liveSafety.deploymentStillActive(threeC);
      await new Promise((r) => setTimeout(r, 150));
      await holder.query("UPDATE deployments SET status = 'stopped', secret = NULL WHERE owner_user_id = $1", [racer.id]);
      await holder.query("COMMIT");
      assert.deepEqual(await claim, { claimed: false, inactive: true }, "the claim waited and saw the stop");
      assert.equal(await unclaimed, false, "the 3Commas re-check waited and saw the stop");
    } finally {
      holder.release();
    }
    assert.equal(await count("SELECT count(*) AS n FROM order_intents WHERE deployment_id = $1", [custom]), 0);
    // The other order: a claim that wins first leaves a pending intent, and deletion then refuses on it.
    const second = await automation(racer.id, "custom");
    const won = await liveSafety.claimIntentWhileActive({ deploymentId: second, dedupeKey: "L-first", action: "buy",
      barTime: Date.now() });
    assert.equal(won.claimed, true);
    const res = await del(racer.cookie);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["signal_unresolved"]);
    await query("DELETE FROM order_intents WHERE deployment_id = $1", [second]);
  });

  await t.test("review M3: with no Bot channel configured, an account that used the Bot is not deleted", async () => {
    const used = await signUp("used-bot@example.com");
    await automation(used.id, "custom", "paused", "1f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a42");
    const never = await signUp("never-bot@example.com");
    const saved = config.manualTradingBotUrl;
    config.manualTradingBotUrl = "";
    try {
      const res = await del(used.cookie);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual((res.json() as { blockers: { code: string }[] }).blockers.map((b) => b.code), ["bot_unconfigured"]);
      assert.equal(await exists(used.id), true);
      assert.equal((await del(never.cookie)).statusCode, 200, "no sign of the Bot: nothing to retire there");
    } finally {
      config.manualTradingBotUrl = saved;
    }
  });

  await t.test("once clear: retired on the Bot, automations stopped and disarmed for good, credentials gone; the other account unaffected", async () => {
    const res = await del(friend.cookie);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await exists(friend.id), false);
    const retire = bot.requests.filter((r) => r.path.endsWith("/account/retire")).at(-1)!;
    const actor = (retire.body as { actor: { platformUserId: string; stepUp: { method: string } } }).actor;
    assert.deepEqual([actor.platformUserId, actor.stepUp.method], [friend.id, "password"]);
    assert.equal(bot.retiredAccounts.has(friend.id), true);

    const rows = (await query<{ id: string; status: string; secret: string | null; bot_uuid: string | null;
      owner_user_id: string | null; owner_deleted_at: Date | null }>(
      "SELECT id, status, secret, bot_uuid, owner_user_id, owner_deleted_at FROM deployments WHERE id = ANY($1::uuid[])",
      [[viaBot, via3c]])).rows;
    assert.equal(rows.length, 2, "the automations' history is kept");
    for (const row of rows) {
      assert.deepEqual([row.status, row.secret, row.bot_uuid, row.owner_user_id], ["stopped", null, null, null], row.id);
      assert.ok(row.owner_deleted_at, "marked as a deleted account's");
    }
    assert.equal(await count("SELECT count(*) AS n FROM bot_webhook_secrets WHERE bot_id = $1", [FRIEND_BOT]), 0);
    assert.equal(await count("SELECT count(*) AS n FROM bot_webhook_secrets WHERE bot_id = 'unrelated-bot'", []), 1);
    assert.equal(await count("SELECT count(*) AS n FROM ai_tokens WHERE user_id = $1", [friend.id]), 0,
      "AI/MCP and compute-device tokens revoked");
    assert.equal((await call(friend.cookie, "GET", "/api/watchlists")).statusCode, 401, "the session no longer works");
    assert.equal((await call(friend.cookie, "GET", "/api/auth/me")).json().authenticated, false);
    assert.equal((await call(friend.cookie, "GET", "/api/bot/account/status")).statusCode, 401,
      "nothing can be signed for the deleted account any more");
    assert.equal(await count("SELECT count(*) AS n FROM admin_audit WHERE action = 'account.delete.trading_retired' AND target = $1",
      [`user:${friend.id}`]), 1);

    // Never claimable or revivable as an ownerless automation — not even by the installation owner.
    const listed = (await call(owner, "GET", "/api/deployments")).json() as { id: string }[];
    assert.ok(!listed.some((d) => d.id === viaBot || d.id === via3c), "not listed as legacy");
    for (const id of [viaBot, via3c]) {
      assert.equal((await call(owner, "GET", `/api/deployments/${id}`)).statusCode, 404);
      assert.notEqual((await call(owner, "POST", `/api/deployments/${id}/claim`, {})).statusCode, 200);
      assert.notEqual((await call(owner, "POST", `/api/deployments/${id}/activate`, {})).statusCode, 200);
    }
    const bulk = await call(owner, "POST", "/api/deployments/claim-legacy", {});
    assert.ok(!JSON.stringify(bulk.json()).includes(viaBot) && !JSON.stringify(bulk.json()).includes(via3c), bulk.body);
    assert.equal(await deploymentRepo.claimDeployment(viaBot, ADMIN_USER_ID), false, "the repository refuses too");
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE id = ANY($1::uuid[]) AND owner_user_id IS NOT NULL",
      [[viaBot, via3c]]), 0);
    assert.equal(await count("SELECT count(*) AS n FROM deployments WHERE id = ANY($1::uuid[]) AND status = 'active'",
      [[viaBot, via3c]]), 0, "the live runner has nothing of it to run");

    // The other account is untouched.
    const theirs = await deploymentRepo.getDeployment(otherDep);
    assert.deepEqual([theirs?.status, theirs?.ownerUserId, theirs?.ownerDeletedAt], ["active", other.id, null]);
    assert.equal((await call(other.cookie, "GET", "/api/deployments")).statusCode, 200);
    assert.equal(bot.retiredAccounts.has(other.id), false);
  });

  await t.test("personal risk limits are relayed for the caller only, with a fresh credential", async () => {
    resetBotControlStateForTests();
    await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [other.id]);
    const setup = await call(other.cookie, "POST", "/api/auth/2fa/setup", { password: PASSWORD });
    assert.equal(setup.statusCode, 200, setup.body);
    const secret = (setup.json() as { secret: string }).secret;
    const on = await call(other.cookie, "POST", "/api/auth/2fa/enable", { code: totpCode(secret, totpStepAt(Date.now())) });
    assert.equal(on.statusCode, 200, on.body);
    const cookie = session(on)!;
    const rid = `limits_${Date.now().toString(36)}_000001`;
    const zero = await call(cookie, "PATCH", "/api/bot/account/risk-limits", { requestId: rid, maxDailyLossQuote: 0,
      credential: { code: "000000" } });
    assert.equal(zero.statusCode, 400, zero.body);
    const noCode = await call(cookie, "PATCH", "/api/bot/account/risk-limits", { requestId: `${rid}a`, maxDailyLossQuote: 25 });
    assert.notEqual(noCode.statusCode, 200, "a fresh credential is required");
    const ok = await call(cookie, "PATCH", "/api/bot/account/risk-limits", { requestId: `${rid}b`, maxDailyLossQuote: 25,
      credential: { code: totpCode(secret, totpStepAt(Date.now() + 30_000)) } });
    assert.equal(ok.statusCode, 200, ok.body);
    const sent = bot.requests.filter((r) => r.path.endsWith("/account/risk-limits")).at(-1)!;
    assert.equal((sent.body as { actor: { platformUserId: string } }).actor.platformUserId, other.id);
    assert.equal(bot.accountLimits.get(other.id)?.maxDailyLossQuote, 25);
  });
});
