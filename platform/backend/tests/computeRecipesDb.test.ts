/**
 * OWNER17:D1 — research recipes on the account's own computers, on a
 * hosted-control-only server (COMPUTE_EXECUTION=devices), through the real
 * API, session gate and token gate, against a real PostgreSQL (own database).
 *
 * The "computer" is this test calling the device routes with a computer key,
 * as the runner's recipe lane does (`compute/recipeRunner.ts`); what its
 * Research service wrote is a FIXTURE (the result previews it would send).
 * The site must never reach a Research service itself: every `fetch` this
 * process makes is recorded and must stay empty, and its research pools are
 * watched and must never have run anything.
 */
process.env.COMPUTE_EXECUTION = "devices";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_compute_recipes`;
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

const PASSWORD = "correct horse battery";
/** What a computer's Research service reports (research `contract.catalog()`, the fields the site reads). */
const CATALOG = {
  trees: [
    { id: "optimizer1y15m", strategy: "ma_rr_v9", timeframe: "15m", kind: "search", status: "current", label: "MA + R:R v9 · 15m",
      universe: ["SOLUSDT", "BTCUSDT"], defaultEvaluationBudget: 50, defaultWorkers: 4, origin: "built-in", sourceTree: "optimizer1y15m",
      outputScopes: ["run", "tree"], algorithmOptions: {}, configuredDateWindow: { range: { start: "2025-07-20T00:00:00Z", end: "now" } },
      lockedConfig: { initialCapital: 10000, commissionPct: 0.1, slippageTicks: 2, secretLookingField: "not kept" },
      parameterDimensions: [{ id: "x", values: [1, 2, 3] }] },
    { id: "full3y1h", strategy: "ma_rr_v9", timeframe: "1h", kind: "replay", status: "historical", label: "full3y1h replay",
      universe: ["SOLUSDT"], sourceTree: "optimizer1y15m", outputScopes: ["run", "tree"], algorithmOptions: { topN: 1000 } },
    { id: "evil", strategy: "ma_rr_v9", timeframe: "15m", kind: "stress", status: "current", label: "not a recipe kind", universe: [] },
    { id: "../escape", strategy: "ma_rr_v9", timeframe: "15m", kind: "search", status: "current", label: "bad id", universe: [] },
  ],
};

test("research recipes run on the account's own computers; this server runs none", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  // Every network call this server makes (it must reach no Research service).
  const fetches: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) => { fetches.push(String(url)); return realFetch(url as string, init as RequestInit); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { bearerFailureLimiter, loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const mode = await import("../src/compute/executionMode");
  const pools = await import("../src/pine/runInWorker");
  const { nativeEngineIdentity } = await import("../src/engine/nativeRun");
  const recipes = await import("../src/compute/recipeJobs");
  const { MAX_DEVICE_ATTEMPTS } = await import("../src/engine/worker");
  assert.equal(mode.computeExecution(), "devices");
  after(() => closePool());
  await migrate();

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "compute-recipes-test-session-secret-0000000000",
    allowSignups: true, emailFrom: "", cookieSecure: false });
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
  const signup = async (email: string) => {
    const res = await call(null, "POST", "/api/auth/signup", { email, password: PASSWORD });
    assert.equal(res.statusCode, 201, res.body);
    return { id: (res.json() as { user: { id: string } }).user.id, cookie: session(res)! };
  };
  type Computer = { token: string; id: string; name: string };
  const enroll = async (who: { id: string; cookie: string }, name: string): Promise<Computer> => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/compute/devices", { name, credential: { password: PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { token: string; device: { id: string } };
    return { token: body.token, id: body.device.id, name };
  };
  type Claimed = { id: string; attemptId: string; kind: string; treeId: string; request: Record<string, unknown>; requestSha256: string };
  const claim = async (c: Computer, catalog?: object) => {
    const res = await bearer(c.token, "POST", "/api/compute/claim",
      { engine: nativeEngineIdentity(), recipes: true, ...(catalog ? { recipeCatalog: catalog } : {}) });
    return { status: res.statusCode, recipe: res.statusCode === 200 ? (res.json() as { recipe: Claimed | null }).recipe : null, body: res.body };
  };
  const beat = (c: Computer, job: Claimed, progress?: object) =>
    bearer(c.token, "POST", `/api/compute/recipes/${job.id}/heartbeat`, { attemptId: job.attemptId, ...(progress ? { progress } : {}) });
  const best = (score: number) => ({ format: "json", truncated: false,
    content: { score, metrics: { net_pct: 12.5, dd_pct: 4, win_rate: 51, trades: 64, profit_factor: 1.6 }, params: { fast: 9, slow: 21 } } });
  const okOutcome = (state = "completed") => ({ kind: "ok", state,
    files: ["artifacts/output/best/SOLUSDT.json", "artifacts/output/best/BTCUSDT.json"], totalFiles: 2,
    previews: { "artifacts/output/best/SOLUSDT.json": best(7), "artifacts/output/best/BTCUSDT.json": best(3) },
    research: { research: { commit: "a".repeat(40), dirty: false }, platform: { commit: "b".repeat(40), dirty: true },
      engineFingerprint: "c".repeat(64), controllerFingerprint: "d".repeat(64), engineFilesMatchRunner: true, path: "/Us" + "ers/someone/secret" /* split: hygiene check bans literal home paths */ } });
  const submit = (c: Computer, job: Claimed, outcome: object, sha = job.requestSha256, engine: object = nativeEngineIdentity()) =>
    bearer(c.token, "POST", `/api/compute/recipes/${job.id}/result`, { attemptId: job.attemptId, requestSha256: sha, outcome, engine });
  const runs = async (who: { cookie: string }) => {
    const res = await call(who.cookie, "GET", "/api/research/optimize/runs");
    assert.equal(res.statusCode, 200, res.body);
    return (res.json() as { runs: { id: string; state: string; waiting: string | null; computer: string | null; note: string | null;
      progress: { completed: number | null; total: number | null }; current: { symbol: string | null } }[] }).runs;
  };
  const start = (who: { cookie: string }, body: object) => call(who.cookie, "POST", "/api/research/optimize/runs", body);
  const SEARCH = { treeId: "optimizer1y15m", symbols: ["SOLUSDT", "BTCUSDT"], effort: "quick" };
  const startSearch = async (who: { cookie: string }) => {
    const res = await start(who, SEARCH);
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { run: { id: string } }).run.id;
  };
  const row = async (id: string) => (await query<{ device_state: string; compute_device_id: string | null; compute_attempts: number }>(
    "SELECT device_state, compute_device_id, compute_attempts FROM research_recipe_runs WHERE run_id = $1", [id])).rows[0]!;
  const lapse = (id: string) => query("UPDATE research_recipe_runs SET heartbeat_at = now() - interval '5 minutes' WHERE run_id = $1", [id]);

  const ada = await signup("ada@example.com");
  const bob = await signup("bob@example.com");
  const adaMac = await enroll(ada, "Ada's Mac");
  const adaPc = await enroll(ada, "Ada's PC");
  const bobMac = await enroll(bob, "Bob's Mac");

  await t.test("no computer has reported a Research service: the page says so in words, and nothing can start", async () => {
    const res = await call(ada.cookie, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 409, res.body);
    assert.equal((res.json() as { code: string }).code, "no_research_computer");
    assert.match((res.json() as { error: string }).error, /none has reported one yet/);
    const refused = await start(ada, SEARCH);
    assert.equal(refused.statusCode, 422, refused.body);
  });

  await t.test("a computer names its own recipes; only its account sees them, checked and bounded", async () => {
    const first = await claim(adaMac, CATALOG);
    assert.equal(first.status, 200, first.body);
    assert.equal(first.recipe, null);
    const res = await call(ada.cookie, "GET", "/api/research/optimize/recipes");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { controller: string | null; runsOn: { sentence: string; computers: { name: string }[] };
      strategies: { key: string; recipes: { treeId: string; resultsScope: string; history?: unknown; costs: object }[] }[] };
    assert.equal(body.controller, null, "no Research service address on a hosted site");
    assert.deepStrictEqual(body.runsOn.computers.map((c) => c.name), ["Ada's Mac"]);
    const listed = body.strategies.flatMap((s) => s.recipes);
    assert.deepStrictEqual(listed.map((r) => r.treeId).sort(), ["full3y1h", "optimizer1y15m"], "only recipe kinds with valid ids");
    assert.ok(listed.every((r) => r.resultsScope === "run"), "always the account's own results, never a leaderboard");
    const stored = JSON.stringify((await query("SELECT recipe_catalog FROM compute_device_reports WHERE device_id = $1", [adaMac.id])).rows);
    assert.doesNotMatch(stored, /secretLookingField|parameterDimensions/, "only the fields the page reads are kept");
    // Bob's account has no computer that reported recipes.
    assert.equal((await call(bob.cookie, "GET", "/api/research/optimize/recipes")).statusCode, 409);
  });

  let searchId = "";
  await t.test("start: validated as before, queued for the account's computers, waiting in words", async () => {
    assert.equal((await start(ada, { ...SEARCH, treeId: "nope" })).statusCode, 422, "a recipe none of her computers offers");
    assert.equal((await start(ada, { ...SEARCH, symbols: ["DOGEUSDT"] })).statusCode, 422, "outside the recipe's list");
    assert.equal((await start(ada, { treeId: "optimizer1y15m", symbols: ["SOLUSDT"] })).statusCode, 400, "a search needs its effort");
    assert.equal((await start(ada, { ...SEARCH, command: "rm -rf /" })).statusCode, 201 /* unknown fields are ignored */);
    await query("UPDATE research_recipe_runs SET device_state = 'stopped' WHERE owner_user_id = $1", [ada.id]);
    const res = await start(ada, { ...SEARCH, workers: "balanced" });
    assert.equal(res.statusCode, 201, res.body);
    const started = res.json() as { run: { id: string; state: string }; queued: boolean; resultsScope: string; waiting: string };
    searchId = started.run.id;
    assert.match(searchId, /^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/, "a run id in the Research service's own form, chosen here");
    assert.deepStrictEqual([started.run.state, started.queued, started.resultsScope], ["created", true, "run"]);
    assert.match(started.waiting, /Waiting for one of your computers/);
    const [listed] = await runs(ada);
    assert.equal(listed!.id, searchId);
    assert.match(listed!.waiting ?? "", /none has taken this run yet/);
    assert.deepStrictEqual(await runs(bob), [], "another account never sees it");
    for (const [method, url] of [["GET", `/api/research/optimize/runs/${searchId}`], ["GET", `/api/research/optimize/runs/${searchId}/results`],
      ["POST", `/api/research/optimize/runs/${searchId}/stop`]] as const) {
      assert.equal((await call(bob.cookie, method, url, method === "POST" ? {} : undefined)).statusCode, 404, `Bob: ${method} ${url}`);
    }
  });

  let job!: Claimed;
  await t.test("claim: only the owner's own computer, with its key, takes it; the request holds only validated fields", async () => {
    assert.equal((await claim(bobMac, CATALOG)).recipe, null, "another account's computer gets nothing");
    const noCatalog = await claim(adaPc);
    assert.equal(noCatalog.recipe, null, "a computer whose Research service does not offer the recipe is not given it");
    assert.equal((await bearer("tsk_" + "x".repeat(43), "POST", "/api/compute/claim", { recipes: true, engine: nativeEngineIdentity() })).statusCode, 401);
    assert.equal((await bearer(adaMac.token, "POST", "/api/compute/claim", { recipes: true, engine: { code: "other" } })).statusCode, 409,
      "a computer on another engine is refused before anything is handed over");
    const got = await claim(adaMac);
    assert.ok(got.recipe, got.body);
    job = got.recipe!;
    assert.equal(job.id, searchId);
    assert.deepStrictEqual(job.request, { name: "Optimize ma_rr_v9 15m · quick", tree: "optimizer1y15m", symbols: ["SOLUSDT", "BTCUSDT"],
      outputScope: "run", evaluationBudget: 50, workers: "balanced" }, "no command, script, executable, credential or market data");
    assert.equal((await claim(adaMac)).recipe, null, "one recipe at a time on a computer");
  });

  await t.test("progress from the computer, readable by its owner only", async () => {
    const ok = await beat(adaMac, job, { state: "running", completed: 30, total: 100, symbol: "SOLUSDT", fold: null, path: "/secret" });
    assert.equal(ok.statusCode, 200, ok.body);
    const [r] = await runs(ada);
    assert.deepStrictEqual([r!.state, r!.computer, r!.progress, r!.current.symbol], ["running", "Ada's Mac", { completed: 30, total: 100 }, "SOLUSDT"]);
    assert.equal((await beat(bobMac, job)).statusCode, 404, "another account's computer: not found");
    assert.equal((await beat(adaPc, job)).statusCode, 409, "another of her computers does not hold this attempt");
    assert.equal((await submit(bobMac, job, okOutcome())).statusCode, 404);
  });

  await t.test("review HIGH-1/MEDIUM-3: a lease lost while the runner is alive is resumed by its next beat, never a stop", async () => {
    const before = (await row(searchId)).compute_attempts;
    for (let blip = 0; blip < MAX_DEVICE_ATTEMPTS + 2; blip += 1) {
      await lapse(searchId);
      await runs(ada); // any read sweeps: the run waits again, held for this computer
      assert.equal((await row(searchId)).device_state, "queued");
      if (blip === 0) {
        const [held] = (await runs(ada)).filter((r) => r.id === searchId) as { waiting: string | null; computerLastSeenAt?: string | null }[];
        assert.match(held!.waiting ?? "", /Waiting for your computer "Ada's Mac"/);
        assert.ok(held!.computerLastSeenAt && Date.parse(held!.computerLastSeenAt) > Date.now() - 60_000, "says when that computer was last seen");
      }
      assert.equal((await claim(adaPc, CATALOG)).recipe, null, "held for the computer whose Research service runs it");
      const back = await beat(adaMac, job, { state: "running", completed: 40 + blip, total: 100 });
      assert.equal(back.statusCode, 200, `blip ${blip}: the same attempt carries on (no "replaced", so no stop there): ${back.body}`);
      assert.equal((await row(searchId)).device_state, "running");
    }
    assert.equal((await row(searchId)).compute_attempts, before, "blips the same computer recovered from are not lost attempts");
  });

  await t.test("lost lease and the runner restarted: the same computer re-takes it and reattaches; the old attempt is told so, not to stop", async () => {
    await lapse(searchId);
    const again = await claim(adaMac);
    assert.ok(again.recipe);
    assert.equal(again.recipe!.id, searchId, "the same run id: the computer finds the run it created, never creating it twice");
    assert.notEqual(again.recipe!.attemptId, job.attemptId);
    const old = await beat(adaMac, job);
    assert.equal(old.statusCode, 409);
    assert.deepStrictEqual(old.json(), { stop: "reattached" }, "the same computer follows it under its new attempt: the run is not stopped there");
    const stale = await submit(adaMac, job, okOutcome());
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal((stale.json() as { reason: string }).reason, "reattached", "the old attempt's results are still refused");
    job = again.recipe!;
  });

  await t.test("results: refused for another request or engine; kept once, as the owner's, saying where they were computed", async () => {
    const wrongHash = await submit(adaMac, job, okOutcome(), "0".repeat(64));
    assert.equal((wrongHash.json() as { reason: string }).reason, "input_mismatch");
    const accepted = await submit(adaMac, job, okOutcome());
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.deepStrictEqual(accepted.json(), { outcome: "accepted", state: "completed" });
    const dup = await submit(adaMac, job, okOutcome());
    assert.deepStrictEqual(dup.json(), { outcome: "duplicate" }, "a repeated upload changes nothing");
    const res = await call(ada.cookie, "GET", `/api/research/optimize/runs/${searchId}/results`);
    assert.equal(res.statusCode, 200, res.body);
    const kept = res.json() as { scope: string; state: string; results: { search: { symbol: string; score: number }[];
      computedOn: { where: string; deviceName: string; researchService: Record<string, unknown> } } };
    assert.deepStrictEqual([kept.scope, kept.state], ["run", "completed"]);
    assert.deepStrictEqual(kept.results.search.map((s) => [s.symbol, s.score]), [["SOLUSDT", 7], ["BTCUSDT", 3]]);
    assert.equal(kept.results.computedOn.where, "device");
    assert.equal(kept.results.computedOn.deviceName, "Ada's Mac");
    assert.equal(kept.results.computedOn.researchService.engineFilesMatchRunner, true);
    assert.doesNotMatch(JSON.stringify(kept), /secret/, "only the bounded provenance fields are kept");
    assert.equal((await call(bob.cookie, "GET", `/api/research/optimize/runs/${searchId}/results`)).statusCode, 404);
    const history = await call(ada.cookie, "GET", `/api/runs/recipe/${searchId}`);
    assert.equal(history.statusCode, 200, history.body);
    const h = (history.json() as { run: { state: string; where: string; device: string } }).run;
    assert.deepStrictEqual([h.state, h.where, h.device], ["done", "device", "Ada's Mac"]);
  });

  await t.test("a computer on another engine: its results are refused and the run ends in words", async () => {
    const id = await startSearch(ada);
    const c = (await claim(adaMac)).recipe!;
    assert.equal(c.id, id);
    const res = await submit(adaMac, c, okOutcome(), c.requestSha256, { ...nativeEngineIdentity(), code: "someone-else" });
    assert.equal((res.json() as { reason: string }).reason, "engine_mismatch");
    const [r] = (await runs(ada)).filter((x) => x.id === id);
    assert.equal(r!.state, "failed");
    assert.match(r!.note ?? "", /different version of the Trading Scene engine/);
  });

  await t.test("Stop: a waiting run ends at once; a running one is stopped on the computer and keeps what it wrote", async () => {
    const waiting = await startSearch(ada);
    const stopped = await call(ada.cookie, "POST", `/api/research/optimize/runs/${waiting}/stop`, {});
    assert.equal((stopped.json() as { state: string }).state, "stopped");
    const running = await startSearch(ada);
    const c = (await claim(adaMac)).recipe!;
    assert.equal(c.id, running, "the stopped run is not taken");
    const asked = await call(ada.cookie, "POST", `/api/research/optimize/runs/${running}/stop`, {});
    assert.equal((asked.json() as { state: string }).state, "stop_requested");
    const told = await beat(adaMac, c);
    assert.equal(told.statusCode, 409);
    assert.deepStrictEqual(told.json(), { stop: "cancelled" });
    const kept = await submit(adaMac, c, okOutcome("stopped"));
    assert.deepStrictEqual(kept.json(), { outcome: "accepted", state: "stopped" });
    const res = (await call(ada.cookie, "GET", `/api/research/optimize/runs/${running}/results`)).json() as { state: string; results: { search: unknown[] } };
    assert.deepStrictEqual([res.state, res.results.search.length], ["stopped", 2]);
  });

  await t.test("the runner stopping hands the run back at once (not a lost attempt); the same computer re-takes it", async () => {
    const id = await startSearch(ada);
    const c = (await claim(adaMac)).recipe!;
    const released = await bearer(adaMac.token, "POST", `/api/compute/recipes/${id}/release`, { attemptId: c.attemptId });
    assert.deepStrictEqual(released.json(), { released: true });
    const r = await row(id);
    assert.deepStrictEqual([r.device_state, r.compute_device_id, r.compute_attempts], ["queued", adaMac.id, 0]);
    assert.equal((await claim(adaPc, CATALOG)).recipe, null);
    const again = (await claim(adaMac)).recipe!;
    assert.equal(again.id, id);
    // Lost too often: ends in words, not retried for ever.
    for (let i = 1; i < MAX_DEVICE_ATTEMPTS; i += 1) { await lapse(id); assert.equal((await claim(adaMac)).recipe?.id, id); }
    await lapse(id);
    assert.equal((await claim(adaMac)).recipe, null);
    const [ended] = (await runs(ada)).filter((x) => x.id === id);
    assert.equal(ended!.state, "failed");
    assert.match(ended!.note ?? "", /stopped reporting/);
  });

  await t.test("a replay re-tests the account's own finished search, on the computer that ran it", async () => {
    const res = await start(ada, { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: searchId });
    assert.equal(res.statusCode, 201, res.body);
    const id = (res.json() as { run: { id: string } }).run.id;
    const r = await row(id);
    assert.equal(r.compute_device_id, adaMac.id, "held for the computer whose Research service holds that search");
    assert.equal((await start(bob, { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: searchId })).statusCode, 404,
      "another account's search is not found");
    await call(ada.cookie, "POST", `/api/research/optimize/runs/${id}/stop`, {});
  });

  await t.test("review MEDIUM-1: a pin to a key that no longer works never holds a run; revoking on the AI-connections page releases it", async () => {
    await query("UPDATE research_recipe_runs SET device_state = 'stopped' WHERE device_state IN ('queued', 'running')");
    const spare = await enroll(ada, "Ada's spare");
    await claim(spare, CATALOG);
    const id = await startSearch(ada);
    assert.equal((await claim(spare)).recipe?.id, id);
    const gone = await call(ada.cookie, "DELETE", `/api/auth/ai-connections/${spare.id}`);
    assert.equal(gone.statusCode, 200, gone.body);
    assert.deepStrictEqual(Object.values(await row(id)).slice(0, 2), ["queued", null], "released and unpinned at once");
    const taken = (await claim(adaPc, CATALOG)).recipe!;
    assert.equal(taken.id, id, "another of her computers takes it");
    assert.equal((await submit(adaPc, taken, okOutcome())).statusCode, 200);
    // A key that expired (or ended by "sign out everywhere") without anyone revoking it: its pin is ignored by a claim.
    const old = await enroll(ada, "Ada's old laptop");
    await claim(old, CATALOG);
    const pinned = await startSearch(ada);
    assert.equal((await claim(old)).recipe?.id, pinned);
    await query("UPDATE research_recipe_runs SET device_state = 'queued', compute_attempt_id = NULL WHERE run_id = $1", [pinned]);
    await query("UPDATE ai_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 minute' WHERE id = $1", [old.id]);
    const [waiting] = (await runs(ada)).filter((r) => r.id === pinned);
    assert.match(waiting!.waiting ?? "", /Waiting for one of your computers/, "not 'waiting for' a computer whose key no longer works");
    const rescued = (await claim(adaPc)).recipe!;
    assert.equal(rescued.id, pinned, "taken by a working computer");
    assert.equal((await submit(adaPc, rescued, okOutcome())).statusCode, 200);
  });

  await t.test("disconnecting a computer releases what it held to the account's other computers", async () => {
    const id = await startSearch(ada);
    const c = (await claim(adaMac)).recipe!;
    assert.equal(c.id, id);
    const gone = await call(ada.cookie, "DELETE", `/api/compute/devices/${adaMac.id}`);
    assert.equal(gone.statusCode, 200, gone.body);
    const r = await row(id);
    assert.deepStrictEqual([r.device_state, r.compute_device_id], ["queued", null]);
    const late = await submit(adaMac, c, okOutcome());
    assert.equal(late.statusCode, 401, "a disconnected computer's results are not stored");
    const taken = (await claim(adaPc, CATALOG)).recipe!;
    assert.equal(taken.id, id, "another of her computers takes it and creates it on its own Research service");
    await submit(adaPc, taken, okOutcome());
    const replay = await start(ada, { treeId: "full3y1h", symbols: ["SOLUSDT"], fromRun: searchId });
    assert.equal(replay.statusCode, 409, "the search it would re-test is on a computer that is gone");
    assert.equal((replay.json() as { code: string }).code, "parent_computer_gone");
  });

  await t.test("bounded: an account has at most a few recipe runs open on its computers", async () => {
    await query("UPDATE research_recipe_runs SET device_state = 'stopped' WHERE device_state IN ('queued', 'running')");
    for (let i = 0; i < recipes.RECIPES_OPEN_CAP; i += 1) await startSearch(ada);
    const over = await start(ada, SEARCH);
    assert.equal(over.statusCode, 429, over.body);
    assert.equal((await start(bob, SEARCH)).statusCode, 201, "the limit is each account's own: Bob's is untouched");
  });

  await t.test("this server ran nothing and reached no Research service", () => {
    assert.deepStrictEqual(fetches, [], "no network call from the site");
    assert.equal(pools.backtestPoolState().acquired, 0);
    assert.equal(pools.poolState().acquired, 0);
  });
});
