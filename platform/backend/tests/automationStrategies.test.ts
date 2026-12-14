/**
 * SAFE-01 — only a strategy the live runner can run may become an automation.
 *
 * ── What was wrong ────────────────────────────────────────────────────────
 *
 * X-01 (P-05): the live runner's own strategy map holds ma_rr_v9, srtrend_v10
 * and mtf_lean. `POST /api/deployments` checked only that the strategy row
 * existed, so the research-only MSB strategies (msb_st, msb_sr) could be
 * created; `LiveRunner.activate` then wrote `status = 'active'` BEFORE loading
 * the strategy, the load threw, and the row stayed "active" with nothing
 * running it — on /trading, the chart rail and the runner badge, for ever.
 *
 * X-02 (P-06): the live evaluator dispatched with a two-way ternary, so any
 * strategy that was not srtrend_v10 or mtf_lean was evaluated as ma_rr_v9.
 *
 * X-03 (A-G2): activation required only the session cookie. Starting an
 * automation that sends real orders now needs the same step-up as a manual
 * BUY (grant tier); pausing and deleting stay one click.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_safe01_automation`;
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const RESEARCH_ONLY = ["msb_st", "msb_sr"];
const SECRET = "safe01-automation-test-secret-0123456789abcdef";

test("the automation list is the live runner's own map, and nothing else", async () => {
  const { AUTOMATION_STRATEGY_KEYS, canAutomate } = await import("../src/engine/liveRunner");
  assert.deepEqual([...AUTOMATION_STRATEGY_KEYS].sort(), ["ma_rr_v9", "mtf_lean", "srtrend_v10"]);
  for (const key of RESEARCH_ONLY) assert.equal(canAutomate(key), false, `${key} must be research only`);
  // Inherited object keys are not strategies.
  for (const key of ["__proto__", "constructor", "toString", "", null, undefined]) {
    assert.equal(canAutomate(key as string | null | undefined), false, String(key));
  }
});

test("X-02 an unknown or research-only strategy has no live evaluator: a typed error, never ma_rr_v9", async () => {
  const { liveStrategyFor, StrategyNotAutomatableError } = await import("../src/engine/liveRunner");
  for (const key of [...RESEARCH_ONLY, "no_such_strategy"]) {
    assert.throws(() => liveStrategyFor(key), (error: unknown) =>
      error instanceof StrategyNotAutomatableError && error.code === "strategy_not_automatable"
      && error.strategyKey === key);
  }
  assert.equal(typeof liveStrategyFor("ma_rr_v9").evaluate, "function");
});

test("automation strategies, activation and step-up against a real database", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, pool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const deploymentRepo = await import("../src/repositories/deployments");
  const strategyRepo = await import("../src/repositories/strategies");
  const symbolRepo = await import("../src/repositories/symbols");
  const { LiveRunner, AUTOMATION_STRATEGY_KEYS, StrategyNotAutomatableError } = await import("../src/engine/liveRunner");
  const { deploymentRoutes } = await import("../src/api/routes/deployments");
  const { Refusal } = await import("../src/security/stepUp");
  const Fastify = (await import("fastify")).default;
  after(() => closePool());
  await migrate();

  await symbolRepo.updateSymbolFilters("SOLUSDT", { priceTick: 0.01, qtyStep: 0.001, minNotional: 5 });
  // A symbol with no exchange filters: loading a deployment on it fails.
  await symbolRepo.addSymbol("SAFEUSDT", "SAFE", "USDT");

  /** The real runner, minus the websocket: subscribing is recorded, not opened. */
  const subscribed: string[] = [];
  const runner = Object.create(LiveRunner.prototype) as InstanceType<typeof LiveRunner>;
  const internals = runner as unknown as { active: Map<string, unknown> };
  Object.assign(runner, {
    ws: { subscribe: (s: string, i: string) => subscribed.push(`${s}|${i}`), unsubscribe: () => {} },
    active: new Map(), refCounts: new Map(), processing: new Set(), holdsLease: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const activeIds = () => [...internals.active.keys()];

  const strategyId = async (key: string) => (await strategyRepo.getStrategyByKey(key))!.id;
  const row = async (key: string, over: Partial<Parameters<typeof deploymentRepo.createDeployment>[0]> = {}) =>
    deploymentRepo.createDeployment({ strategyId: await strategyId(key), symbol: "SOLUSDT", timeframe: "15m",
      params: {}, delivery: "paper", buyQuoteQty: 10, ...over });
  const statusOf = async (id: string) => (await deploymentRepo.getDeployment(id))!.status;

  await t.test("every registry entry activates, loads into the runner, and pauses again", async () => {
    for (const key of AUTOMATION_STRATEGY_KEYS) {
      const dep = await row(key);
      await runner.activate(dep);
      assert.equal(await statusOf(dep.id), "active", key);
      assert.ok(activeIds().includes(dep.id), `${key} is marked active but the runner did not load it`);
      await runner.deactivate(dep.id);
      assert.equal(await statusOf(dep.id), "paused", key);
      assert.equal(activeIds().includes(dep.id), false, key);
    }
    assert.ok(subscribed.length > 0, "an activation subscribed no feed");
  });

  await t.test("a research-only strategy is refused by the runner and stays paused", async () => {
    for (const key of RESEARCH_ONLY) {
      const dep = await row(key);
      await assert.rejects(() => runner.activate(dep),
        (e: unknown) => e instanceof StrategyNotAutomatableError && e.strategyKey === key);
      assert.equal(await statusOf(dep.id), "paused", `${key} was left active with nothing running it`);
      assert.equal(activeIds().includes(dep.id), false, key);
    }
  });

  await t.test("a load failure leaves the deployment paused (load happens before the status is written)", async () => {
    const dep = await row("ma_rr_v9", { symbol: "SAFEUSDT" });
    await assert.rejects(() => runner.activate(dep), /no tick size/);
    assert.equal(await statusOf(dep.id), "paused");
    assert.equal(activeIds().includes(dep.id), false);
  });

  await t.test("X-02 a research-only deployment already marked active is never evaluated as ma_rr_v9", async () => {
    const dep = await row("msb_sr");
    await deploymentRepo.setDeploymentStatus(dep.id, "active", dep.revision);
    const fresh = (await deploymentRepo.getDeployment(dep.id))!;
    const evaluate = (runner as unknown as { evaluateDeployment: (id: string, d: unknown, bar: number) => Promise<void> })
      .evaluateDeployment.bind(runner);
    await assert.rejects(
      () => evaluate(dep.id, { row: fresh, params: {}, strategyKey: "msb_sr", priceTick: 0.01, feeds: [], barIndexBase: 0 },
        Date.UTC(2026, 0, 1)),
      (e: unknown) => e instanceof StrategyNotAutomatableError);
    await deploymentRepo.setDeploymentStatus(dep.id, "paused");
  });

  // ── the routes ────────────────────────────────────────────────────────────
  const stepUpCalls: string[] = [];
  let stepUpBarrier: (() => Promise<void>) | undefined;
  let stepUpAnswer: "refuse" | "accept" = "refuse";
  const stepUp = async (req: { url: string }) => {
    stepUpCalls.push(req.url);
    await stepUpBarrier?.();
    if (stepUpAnswer === "refuse") {
      throw new Refusal(400, "step_up_required", "Enter the code from your authenticator app to confirm.",
        { method: "totp", tier: "grant" });
    }
    return { method: "grant" as const, at: new Date().toISOString() };
  };
  const app = Fastify({ logger: false });
  await app.register(deploymentRoutes(() => runner, { stepUp }));
  t.after(() => app.close());
  const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, payload });
  const activate = (dep: { id: string; revision: string }, extra = {}) =>
    post(`/api/deployments/${dep.id}/activate`, { acknowledgedRevision: dep.revision, ...extra });
  const read = (id: string) => deploymentRepo.getDeployment(id).then((dep) => dep!);
  const assertPaused = async (id: string) => {
    assert.equal(await statusOf(id), "paused");
    assert.equal(activeIds().includes(id), false);
  };
  const countRows = async () => Number((await query<{ n: string }>("SELECT count(*) AS n FROM deployments")).rows[0]!.n);

  await t.test("a stale acknowledgement cannot start an edited automation", async () => {
    const dep = await row("ma_rr_v9");
    const url = `/api/deployments/${dep.id}`;
    const acknowledged = (await app.inject({ method: "GET", url })).json();
    const edited = await app.inject({ method: "PATCH", url, payload: { buyQuoteQty: 50 } });
    assert.equal(edited.statusCode, 200, edited.body);
    const res = await post(`${url}/activate`, { acknowledgedRevision: acknowledged.revision });
    const current = (await app.inject({ method: "GET", url })).json();
    assert.deepEqual({ http: res.statusCode, code: res.json().code, status: current.status,
      size: current.buyQuoteQty, installed: activeIds().includes(dep.id) },
    { http: 409, code: "deployment_changed", status: "paused", size: 50, installed: false });
  });

  await t.test("missing acknowledgement is refused for paper too", async () => {
    const dep = await row("ma_rr_v9");
    const res = await post(`/api/deployments/${dep.id}/activate`);
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().code, "activation_acknowledgement_required");
    await assertPaused(dep.id);
  });

  await t.test("an edit between the challenge and credential retry needs a new acknowledgement", async () => {
    const dep = await row("ma_rr_v9", { delivery: "custom", webhookUrl: "https://fixture.invalid/hook", secret: SECRET });
    stepUpAnswer = "refuse";
    assert.equal((await activate(dep)).json().code, "step_up_required");
    assert.ok(await deploymentRepo.updateDeployment(dep.id, { buyQuoteQty: 50 }, dep.revision));
    stepUpCalls.length = 0;
    const retry = await activate(dep, { credential: { code: "123456" } });
    assert.equal(retry.statusCode, 409, retry.body);
    assert.equal(retry.json().code, "deployment_changed");
    assert.deepEqual(stepUpCalls, [], "a stale retry must not spend a credential");
    await assertPaused(dep.id);
  });

  await t.test("changing the target during step-up rejects the original revision", async () => {
    const dep = await row("ma_rr_v9", { delivery: "custom", webhookUrl: "https://fixture.invalid/original", secret: SECRET });
    const entered = deferred();
    const resume = deferred();
    stepUpAnswer = "accept";
    stepUpBarrier = async () => { entered.resolve(); await resume.promise; };
    const request = activate(dep, { credential: { code: "123456" } });
    try {
      await entered.promise;
      assert.ok(await deploymentRepo.updateDeployment(dep.id, { webhookUrl: "https://fixture.invalid/edited" }, dep.revision));
    } finally {
      stepUpBarrier = undefined;
      resume.resolve();
    }
    const res = await request;
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "deployment_changed");
    assert.equal((await read(dep.id)).webhookUrl, "https://fixture.invalid/edited");
    await assertPaused(dep.id);
  });

  await t.test("changing paper to live or deleting after load cannot install a runner entry", async () => {
    const loader = runner as unknown as { loadDeployment: (dep: Awaited<ReturnType<typeof row>>) => Promise<unknown> };
    const original = loader.loadDeployment;
    for (const action of ["edit", "delete"]) {
      const dep = await row("ma_rr_v9");
      const loaded = deferred();
      const resume = deferred();
      loader.loadDeployment = async function (snapshot) {
        const prepared = await original.call(this, snapshot);
        loaded.resolve();
        await resume.promise;
        return prepared;
      };
      stepUpCalls.length = 0;
      const request = activate(dep);
      try {
        await loaded.promise;
        if (action === "edit") {
          assert.ok(await deploymentRepo.updateDeployment(dep.id, { delivery: "custom", secret: SECRET,
            webhookUrl: "https://fixture.invalid/new" }, dep.revision));
        } else {
          assert.equal(await deploymentRepo.deleteDeployment(dep.id), true);
        }
      } finally {
        loader.loadDeployment = original;
        resume.resolve();
      }
      const res = await request;
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(res.json().code, "deployment_changed");
      assert.deepEqual(stepUpCalls, [], "paper acknowledgement cannot grant a live start");
      assert.equal(activeIds().includes(dep.id), false);
      assert.equal((await deploymentRepo.getDeployment(dep.id))?.status, action === "edit" ? "paused" : undefined);
    }
  });

  await t.test("two activations using one revision install at most once", async () => {
    const dep = await row("ma_rr_v9");
    const results = await Promise.all([activate(dep), activate(dep)]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await statusOf(dep.id), "active");
    await runner.deactivate(dep.id);
  });

  await t.test("a PATCH that saw paused cannot switch to live after activation wins the row lock", async () => {
    const dep = await row("ma_rr_v9");
    const client = await pool.connect();
    let patch: PromiseLike<Awaited<ReturnType<typeof post>>> | undefined;
    const oldHosts = config.allowedWebhookHosts;
    config.allowedWebhookHosts = [...oldHosts, "fixture.invalid"];
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM deployments WHERE id = $1 FOR UPDATE", [dep.id]);
      patch = app.inject({ method: "PATCH", url: `/api/deployments/${dep.id}`,
        payload: { delivery: "custom", webhookUrl: "https://fixture.invalid/new", secret: SECRET, buyQuoteQty: 10 } })
        .then((result) => result);
      // Wait for PATCH to complete validation and actually block on its UPDATE.
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i++) {
        const waiting = await query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE deployments SET delivery = %'");
        blocked = waiting.rows.length === 1;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(blocked, "PATCH did not reach its conditional write");
      await client.query("UPDATE deployments SET status = 'active' WHERE id = $1", [dep.id]);
      await client.query("COMMIT");
      const res = await patch;
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(res.json().code, "deployment_changed");
      assert.equal((await read(dep.id)).delivery, "paper");
      assert.equal(await statusOf(dep.id), "active");
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await patch;
      config.allowedWebhookHosts = oldHosts;
      await runner.deactivate(dep.id);
    }
  });

  await t.test("the routes expose the same list", async () => {
    const res = await app.inject({ method: "GET", url: "/api/deployments/automatable-strategies" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { keys: [...AUTOMATION_STRATEGY_KEYS] });
  });

  await t.test("creating a research-only automation is refused with a typed error, and nothing is stored", async () => {
    for (const key of RESEARCH_ONLY) {
      const before = await countRows();
      const res = await post("/api/deployments", { strategyKey: key, symbol: "SOLUSDT", timeframe: "15m",
        delivery: "paper", buyQuoteQty: 10 });
      assert.equal(res.statusCode, 409, key);
      assert.equal(res.json().code, "strategy_not_automatable", key);
      assert.match(res.json().error, /Research only/);
      assert.equal(await countRows(), before, `${key} created a row`);
    }
    const ok = await post("/api/deployments", { strategyKey: "ma_rr_v9", symbol: "SOLUSDT", timeframe: "15m",
      delivery: "paper", buyQuoteQty: 10 });
    assert.equal(ok.statusCode, 201, ok.body);
  });

  await t.test("activating a research-only row through the API is refused before any credential is asked", async () => {
    for (const key of RESEARCH_ONLY) {
      const dep = await row(key, { delivery: "custom", webhookUrl: "http://127.0.0.1:9/hook", secret: SECRET });
      stepUpCalls.length = 0;
      const res = await activate(dep);
      assert.equal(res.statusCode, 409, key);
      assert.equal(res.json().code, "strategy_not_automatable");
      assert.equal(stepUpCalls.length, 0, "a code was asked for a command that is refused anyway");
      assert.equal(await statusOf(dep.id), "paused");
    }
  });

  await t.test("X-03 activating a live-delivery automation needs step-up; refused means still paused", async () => {
    const dep = await row("ma_rr_v9", { delivery: "custom", webhookUrl: "http://127.0.0.1:9/hook", secret: SECRET });
    stepUpCalls.length = 0;
    stepUpAnswer = "refuse";
    const refused = await activate(dep);
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.json().code, "step_up_required");
    assert.equal(refused.json().method, "totp");
    assert.equal(stepUpCalls.length, 1);
    assert.equal(await statusOf(dep.id), "paused");

    stepUpAnswer = "accept";
    const accepted = await activate(dep, { credential: { code: "123456" } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(accepted.json().status, "active");
    assert.equal(accepted.json().secret, "[CONFIGURED]", "the secret never leaves the server");

    // Pausing and deleting add no friction.
    stepUpCalls.length = 0;
    stepUpAnswer = "refuse";
    const paused = await post(`/api/deployments/${dep.id}/pause`);
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.json().status, "paused");
    const deleted = await app.inject({ method: "DELETE", url: `/api/deployments/${dep.id}` });
    assert.equal(deleted.statusCode, 204);
    assert.equal(stepUpCalls.length, 0, "pause or delete asked for a code");
  });

  await t.test("paper and log-only activation ask for nothing", async () => {
    for (const delivery of ["paper", "off"] as const) {
      const dep = await row("mtf_lean", { delivery });
      stepUpCalls.length = 0;
      stepUpAnswer = "refuse";
      const res = await activate(dep);
      assert.equal(res.statusCode, 200, `${delivery}: ${res.body}`);
      assert.equal(stepUpCalls.length, 0, delivery);
      await post(`/api/deployments/${dep.id}/pause`);
    }
  });

  await t.test("an active simulation cannot be switched to real orders by an edit", async () => {
    const dep = await row("ma_rr_v9", { delivery: "paper" });
    stepUpAnswer = "accept";
    assert.equal((await activate(dep)).statusCode, 200);
    const res = await app.inject({ method: "PATCH", url: `/api/deployments/${dep.id}`,
      payload: { delivery: "custom", webhookUrl: "http://127.0.0.1:9/hook", secret: SECRET, buyQuoteQty: 10 } });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, "pause_before_live_delivery");
    assert.equal((await deploymentRepo.getDeployment(dep.id))!.delivery, "paper");
    // Paused, the same edit is allowed; activating it then asks for the code.
    await post(`/api/deployments/${dep.id}/pause`);
    const edited = await app.inject({ method: "PATCH", url: `/api/deployments/${dep.id}`,
      payload: { delivery: "custom", webhookUrl: "http://127.0.0.1:9/hook", secret: SECRET, buyQuoteQty: 10 } });
    // `validateWebhookUrl` may refuse this host under the test allowlist; the halt rule is what is under test.
    assert.notEqual(edited.json().code, "pause_before_live_delivery");
  });

  await t.test("the real step-up is the default: with sign-in off a live activation is refused", async () => {
    const previous = config.authEnabled;
    config.authEnabled = false;
    t.after(() => { config.authEnabled = previous; });
    const real = Fastify({ logger: false });
    await real.register(deploymentRoutes(() => runner));
    t.after(() => real.close());
    const dep = await row("srtrend_v10", { delivery: "custom", webhookUrl: "http://127.0.0.1:9/hook", secret: SECRET });
    const res = await real.inject({ method: "POST", url: `/api/deployments/${dep.id}/activate`, payload: { acknowledgedRevision: dep.revision } });
    assert.ok(res.statusCode === 401 || res.statusCode === 403, `${res.statusCode} ${res.body}`);
    assert.ok(["auth_disabled", "not_authenticated"].includes(res.json().code), res.body);
    assert.equal(await statusOf(dep.id), "paused");
  });
});
