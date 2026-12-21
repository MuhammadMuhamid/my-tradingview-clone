/**
 * OWNER17:CMP-06 — a hosted-control-only server (COMPUTE_EXECUTION=devices)
 * with the account's own computers, through the real API, session gate and
 * token gate, against a real PostgreSQL (its own database).
 *
 * The "computer" here is this test calling the three device routes and
 * simulating the input it was sent with `simulateNative` (the pure engine,
 * exactly what the device runner's worker thread runs). The server half
 * never simulates: in this mode every in-process executor refuses
 * (`computeExecutionMode.test.ts`); here the queue is proven to wait for a
 * computer instead.
 *
 * DATA: SYNTHETIC FIXTURE candles for an invented SIMUSDT in the local
 * candle store (`support/computeSeed.ts`). No provider is read.
 */
process.env.COMPUTE_EXECUTION = "devices";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_compute_devices`;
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
const TOKEN = /^tsk_[A-Za-z0-9_-]{43}$/;

test("hosted control with the account's own computers", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { bearerFailureLimiter, loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const mode = await import("../src/compute/executionMode");
  const worker = await import("../src/engine/worker");
  const repo = await import("../src/repositories/backtests");
  const { simulateNative, nativeEngineIdentity } = await import("../src/engine/nativeRun");
  const { decodeNativeInput, encodeWire } = await import("../src/compute/wire");
  const { seedSimMarket, simBacktestBody } = await import("./support/computeSeed");

  assert.equal(mode.computeExecution(), "devices", "this file runs the server as hosted control only");
  after(() => closePool());
  await migrate();
  await seedSimMarket((text, params) => query(text, params));

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "compute-devices-test-session-secret-000000000",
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
  const enroll = async (who: { id: string; cookie: string }, name: string) => {
    stepUpLimiter.reset(who.id);
    const res = await call(who.cookie, "POST", "/api/compute/devices", { name, credential: { password: PASSWORD } });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { token: string; device: { id: string } };
    return { token: body.token, id: body.device.id, name };
  };
  const queue = async (who: { cookie: string }) => {
    const res = await call(who.cookie, "POST", "/api/backtests", simBacktestBody());
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { id: string }).id;
  };
  const read = async (who: { cookie: string }, id: string) => {
    const res = await call(who.cookie, "GET", `/api/backtests/${id}`);
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { status: string; error: string | null; endReason: string | null; metrics: { totalTrades: number } | null;
      computeWaiting: string | null; computeDevice: string | null };
  };
  type Job = { id: string; attemptId: string; input: string; inputSha256: string };
  const claim = async (device: { token: string }) => {
    const res = await bearer(device.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() });
    assert.equal(res.statusCode, 200, res.body);
    // R25: a claim that states no Pine engine is told so (the runner then says it takes native runs only).
    assert.equal((res.json() as { pineEngine?: boolean }).pineEngine, false);
    return (res.json() as { job: Job | null }).job;
  };
  const beat = (device: { token: string }, job: Job, stage?: string) =>
    bearer(device.token, "POST", `/api/compute/jobs/${job.id}/heartbeat`, { attemptId: job.attemptId, ...(stage ? { stage } : {}) });
  /** What the computer does: decode, simulate with the shared engine, encode. */
  const simulate = (job: Job) => encodeWire(simulateNative(decodeNativeInput(job.input)));
  // Review L2: a result names the engine the computer ran (its own statement).
  const report = (device: { token: string }, job: Job, outcome: object, sha = job.inputSha256, engine: object | null = nativeEngineIdentity()) =>
    bearer(device.token, "POST", `/api/compute/jobs/${job.id}/result`,
      { attemptId: job.attemptId, inputSha256: sha, outcome, ...(engine ? { engine } : {}) });
  const clearQueue = () => query("UPDATE backtests SET status = 'done' WHERE status IN ('queued', 'running')");

  const ada = await signup("ada@example.com");
  const bob = await signup("bob@example.com");
  let adaMac!: Awaited<ReturnType<typeof enroll>>;
  let bobMac!: Awaited<ReturnType<typeof enroll>>;

  await t.test("enrolment: the signed-in account, a fresh confirmation, a key shown once and stored as a hash", async () => {
    stepUpLimiter.reset(ada.id);
    const bare = await call(ada.cookie, "POST", "/api/compute/devices", { name: "Ada's Mac" });
    assert.equal(bare.statusCode, 400, bare.body);
    assert.equal((bare.json() as { code: string }).code, "step_up_required");
    const anonymous = await call(null, "POST", "/api/compute/devices", { name: "x", credential: { password: PASSWORD } });
    assert.equal(anonymous.statusCode, 401);
    adaMac = await enroll(ada, "Ada's Mac");
    bobMac = await enroll(bob, "Bob's Mac");
    assert.match(adaMac.token, TOKEN);
    const { rows } = await query<{ token_hash: string; scopes: string[]; user_id: string }>(
      "SELECT token_hash, scopes, user_id FROM ai_tokens WHERE id = $1", [adaMac.id]);
    assert.equal(rows[0]!.token_hash, createHash("sha256").update(adaMac.token).digest("hex"));
    assert.deepStrictEqual(rows[0]!.scopes, ["compute:device"], "a computer's key can do this and nothing else");
    assert.equal(rows[0]!.user_id, ada.id);
    const dump = JSON.stringify((await query("SELECT * FROM ai_tokens")).rows);
    assert.ok(!dump.includes(adaMac.token), "the key itself is stored nowhere");
    const list = (await call(ada.cookie, "GET", "/api/compute/devices")).json() as { mode: string; engine: string; devices: { id: string }[] };
    assert.equal(list.mode, "devices");
    // R25: the list names this site's engine in the words a computer's start-up log line uses.
    const { engineLabel } = await import("../src/compute/wire");
    const { runnerEngine } = await import("../src/compute/deviceRunner");
    assert.equal(list.engine, engineLabel(runnerEngine()));
    assert.match(list.engine, /^native:[0-9a-z:]+ · pine:[0-9a-f]+$/);
    assert.deepStrictEqual(list.devices.map((d) => d.id), [adaMac.id], "Ada sees her computer only");
    const ai = (await call(ada.cookie, "GET", "/api/auth/ai-connections")).json() as { connections: unknown[] };
    assert.equal(ai.connections.length, 0, "a computer is not listed as an AI connection");
  });

  await t.test("a computer's key reaches the three device routes and nothing else; nothing else reaches them", async () => {
    for (const [method, url] of [["GET", "/api/backtests"], ["POST", "/api/backtests"], ["GET", "/api/compute/devices"],
      ["POST", "/api/compute/devices"], ["GET", "/api/optimizer/runs"], ["POST", "/api/pine/run"]] as const) {
      const res = await bearer(adaMac.token, method, url, {});
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
    }
    // Review L3: not even the "who am I" routes every AI connection may read.
    for (const url of ["/api/auth/ai-connections/current", "/readyz"]) {
      const res = await bearer(adaMac.token, "GET", url);
      assert.equal(res.statusCode, 403, `${url}: ${res.body}`);
      assert.equal((res.json() as { code: string }).code, "not_available_to_computer");
    }
    // A browser session (even the account's own) cannot claim as a computer.
    const bySession = await call(ada.cookie, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() });
    assert.equal(bySession.statusCode, 403);
    // An AI connection that may run research is still not a computer.
    stepUpLimiter.reset(ada.id);
    const ai = await call(ada.cookie, "POST", "/api/auth/ai-connections",
      { name: "Claude", access: "edit", extra: ["research:run"], credential: { password: PASSWORD } });
    assert.equal(ai.statusCode, 201, ai.body);
    const aiClaim = await bearer((ai.json() as { token: string }).token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() });
    assert.equal(aiClaim.statusCode, 403);
    assert.equal((aiClaim.json() as { scope?: string }).scope, "compute:device");
    const whoAmI = await bearer((ai.json() as { token: string }).token, "GET", "/api/auth/ai-connections/current");
    assert.equal(whoAmI.statusCode, 200, "an AI connection still reads who it is");
    // And the AI-connection form cannot be talked into the computer scope.
    stepUpLimiter.reset(ada.id);
    const sneaky = await call(ada.cookie, "POST", "/api/auth/ai-connections",
      { name: "x", access: "look", extra: ["compute:device"], credential: { password: PASSWORD } });
    assert.equal(sneaky.statusCode, 400);
  });

  await t.test("offline: with no computer asking, a queued run waits visibly and this server never runs it", async () => {
    await clearQueue();
    const id = await queue(ada);
    const control = worker.startComputeControl({ info: () => {}, warn: () => {}, error: () => {} }, 50);
    await new Promise((r) => setTimeout(r, 400));
    control.stop();
    const row = await read(ada, id);
    assert.equal(row.status, "queued");
    assert.equal(row.computeWaiting, mode.WAITING_FOR_COMPUTER);
    assert.equal(row.computeDevice, null);
    await assert.rejects(() => worker.processNextBacktest({ info: () => {}, error: () => {} }), /hosted control only/);
    assert.equal((await read(ada, id)).status, "queued", "still waiting: nothing here claimed it");
  });

  /*
   * OWNER17:CMP-10 supersedes CMP-06's refusals: Pine searches and Stress now
   * run on the account's computers (computeWorkloadsDb.test.ts), so the
   * request is checked as anywhere else — never refused for "hosted control only".
   */
  await t.test("CMP-10: Pine searches and Stress are no longer refused for hosted control only", async () => {
    const pine = await call(ada.cookie, "POST", "/api/optimizer/runs", { pineScriptId: "00000000-0000-4000-8000-000000000003",
      symbol: "SIMUSDT", timeframe: "1h", varied: [] });
    assert.notEqual(pine.statusCode, 409, pine.body);
    assert.doesNotMatch(pine.body, /hosted control only|hosted_control_only/);
    const preview = await call(ada.cookie, "POST", "/api/optimizer/runs/preview", { pineScriptId: "00000000-0000-4000-8000-000000000003" });
    assert.notEqual(preview.statusCode, 409, preview.body);
    const stress = await call(ada.cookie, "POST", "/api/stress/runs", {});
    assert.notEqual(stress.statusCode, 409, stress.body);
    assert.doesNotMatch(stress.body, /hosted_control_only/);
  });

  await t.test("a computer on a different engine is refused before it is given anything", async () => {
    const res = await bearer(adaMac.token, "POST", "/api/compute/claim", { engine: { ...nativeEngineIdentity(), code: "native:other" } });
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { code: string }).code, "engine_mismatch");
  });

  await t.test("wrong account: another account's computer is never offered the run and cannot touch it", async () => {
    const waiting = (await query<{ id: string }>("SELECT id FROM backtests WHERE status = 'queued'")).rows[0]!.id;
    assert.equal(await claim(bobMac), null, "Bob's computer sees nothing of Ada's");
    const fake = { id: waiting, attemptId: "00000000-0000-4000-8000-000000000001", input: "", inputSha256: "0".repeat(64) };
    assert.equal((await beat(bobMac, fake)).statusCode, 404);
    assert.equal((await report(bobMac, fake, { kind: "error", message: "x" })).statusCode, 404);
    assert.equal((await call(bob.cookie, "GET", `/api/backtests/${waiting}`)).statusCode, 404);
    assert.equal((await read(ada, waiting)).status, "queued");
  });

  let finished!: Job;
  await t.test("claim, durable progress, completion: the computer's result is stored once, for its attempt", async () => {
    const job = (await claim(adaMac))!;
    assert.ok(job, "Ada's computer gets Ada's run");
    finished = job;
    assert.equal(createHash("sha256").update(job.input).digest("hex"), job.inputSha256);
    let row = await read(ada, job.id);
    assert.equal(row.status, "running");
    assert.equal(row.computeDevice, "Ada's Mac");
    const ok = await beat(adaMac, job, "simulating");
    assert.equal(ok.statusCode, 200, ok.body);
    const { rows: [stage] } = await query<{ compute_stage: string; compute_attempts: number }>(
      "SELECT compute_stage, compute_attempts FROM backtests WHERE id = $1", [job.id]);
    assert.equal(stage!.compute_stage, "simulating", "progress is in the database, not in a process");
    assert.equal(stage!.compute_attempts, 1);
    const res = await report(adaMac, job, { kind: "ok", result: simulate(job) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((res.json() as { outcome: string }).outcome, "accepted");
    row = await read(ada, job.id);
    assert.equal(row.status, "done");
    assert.ok(row.metrics && row.metrics.totalTrades > 0, "the fixture traded, and the trades were stored");
    const trades = await call(ada.cookie, "GET", `/api/backtests/${job.id}/trades`);
    assert.equal((trades.json() as unknown[]).length, row.metrics!.totalTrades);
    const again = await report(adaMac, job, { kind: "ok", result: simulate(job) });
    assert.equal((again.json() as { outcome: string }).outcome, "duplicate", "a resend changes nothing");
    assert.equal((await read(ada, job.id)).metrics!.totalTrades, row.metrics!.totalTrades);
    const after = await beat(adaMac, job);
    assert.equal(after.statusCode, 409, "a finished run tells the computer to stop");
  });

  await t.test("the stored result equals the engine's own run of the same input", async () => {
    const { rows: [stored] } = await query<{ metrics: unknown; engine_fingerprint: string;
      result_provenance: { engineVersion: string; computedOn: Record<string, unknown> } }>(
      "SELECT metrics, engine_fingerprint, result_provenance FROM backtests WHERE id = $1", [finished.id]);
    const expected = simulateNative(decodeNativeInput(finished.input));
    assert.deepStrictEqual(stored!.metrics, JSON.parse(JSON.stringify(expected.metrics)));
    assert.equal(stored!.result_provenance.engineVersion, "v2-corrected");
    // Review L2: the result says where it was computed and that its engine is the computer's statement.
    const engine = nativeEngineIdentity();
    assert.deepStrictEqual(stored!.result_provenance.computedOn, {
      where: "device", deviceId: adaMac.id, deviceName: adaMac.name,
      engine: { code: engine.code, corrections: engine.corrections, merge: engine.merge },
      engineCheck: "reported by the computer; accepted because it equals this server's engine — not re-run here",
      // R26 review F4(d): recorded, never a refusal (this test's report did not state a Node major).
      node: { computer: null, site: process.versions.node.split(".")[0], same: null },
    });
    assert.equal(stored!.engine_fingerprint, engine.corrections, "the stamp is the engine the computer reported");
  });

  await t.test("a settings search: its settings are the searcher's, run on the searcher's computer, ranked as before", async () => {
    await clearQueue();
    const body = simBacktestBody();
    const res = await call(ada.cookie, "POST", "/api/optimizer/runs", {
      strategyKey: body.strategyKey, symbol: body.symbol, timeframe: body.timeframe, startTime: body.startTime,
      endTime: body.endTime, baseParams: body.params, varied: [{ key: "touchAtrMult", values: [0.85, 1.1] }], budget: 2,
    });
    assert.equal(res.statusCode, 201, res.body);
    const searchId = (res.json() as { run: { id: string } }).run.id;
    assert.equal(await claim(bobMac), null, "Bob's computer is not offered Ada's search");
    const seen = new Set<string>();
    for (;;) {
      const job = await claim(adaMac);
      if (!job) break;
      seen.add(job.id);
      const done = await report(adaMac, job, { kind: "ok", result: simulate(job) });
      assert.equal((done.json() as { outcome: string }).outcome, "accepted");
    }
    assert.equal(seen.size, 2, "both settings ran, each claimed once");
    const view = await call(ada.cookie, "GET", `/api/optimizer/runs/${searchId}`);
    assert.equal(view.statusCode, 200, view.body.slice(0, 400));
    const search = view.json() as { run: { status: string }; progress: { done: number; total: number }; engineConsistent?: boolean };
    assert.equal(search.progress.done, 2);
    assert.equal(search.run.status, "done");
    assert.equal((await call(bob.cookie, "GET", `/api/optimizer/runs/${searchId}`)).statusCode, 404);
  });

  await t.test("CMP-11: a search's later settings arrive without the market data columns the computer holds", async () => {
    await clearQueue();
    const { InputCache, wireBlobs } = await import("../src/compute/inputCache");
    type InputPart = import("../src/compute/inputCache").InputPart;
    const { resentNote } = await import("../src/compute/deviceJobs");
    const body = simBacktestBody();
    const res = await call(ada.cookie, "POST", "/api/optimizer/runs", {
      strategyKey: body.strategyKey, symbol: body.symbol, timeframe: body.timeframe, startTime: body.startTime,
      endTime: body.endTime, baseParams: body.params, varied: [{ key: "touchAtrMult", values: [0.85, 1.1, 1.35] }], budget: 3,
    });
    assert.equal(res.statusCode, 201, res.body);
    const cache = new InputCache(64 * 1048576);
    type Sent = Job & { inputParts?: unknown };
    const claimHolding = async (device: { token: string }, held: string[], extra: object = {}) => {
      const r = await bearer(device.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity(), inputCache: { held }, ...extra });
      assert.equal(r.statusCode, 200, r.body);
      return { job: (r.json() as { job: Sent | null }).job, bytes: r.body.length };
    };

    // Under critical memory pressure the computer reports in and is handed nothing, though a setting waits.
    assert.equal((await claimHolding(adaMac, [], { take: false })).job, null);

    const first = await claimHolding(adaMac, [...cache.offer().keys()]);
    assert.ok(first.job && typeof first.job.input === "string" && first.job.inputParts === undefined, "nothing held: the whole input");
    cache.learn(first.job.input);
    assert.ok(cache.size > 0, "the computer keeps the columns");
    assert.equal((await report(adaMac, first.job, { kind: "ok", result: simulate(first.job) })).json().outcome, "accepted");

    // Review LOW 3: Bob has his own run on the SAME candles, and his computer names Ada's column hashes
    // (as if guessed). He gets only his own run; every reference is a column of HIS input, which his
    // computer cannot satisfy from Ada's cache (it holds nothing): it hands back and receives it whole.
    const bobRun = await queue(bob);
    const adaHeld = [...cache.offer().keys()];
    const bobFirst = await claimHolding(bobMac, adaHeld);
    assert.equal(bobFirst.job?.id, bobRun, "Bob's computer is offered only Bob's run");
    const bobRefs = (bobFirst.job!.inputParts as InputPart[] | undefined ?? [])
      .flatMap((p) => (typeof p === "string" ? [] : [p.ref]));
    assert.ok(bobRefs.length > 0, "the same candles: Bob's input shares columns with Ada's (not a vacuous check)");
    assert.equal(InputCache.assemble(bobFirst.job!.inputParts, new InputCache(1 << 20).offer()), null,
      "Bob's own (empty) cache cannot satisfy a reference: nothing of Ada's reaches him");
    assert.equal((await bearer(bobMac.token, "POST", `/api/compute/jobs/${bobRun}/release`,
      { attemptId: bobFirst.job!.attemptId, reason: "input_unreadable" })).statusCode, 200);
    const bobWhole = await claimHolding(bobMac, []);
    assert.equal(bobWhole.job?.id, bobRun);
    const bobInput = bobWhole.job!.input;
    assert.equal(createHash("sha256").update(bobInput).digest("hex"), bobWhole.job!.inputSha256);
    const bobColumns = new Map(wireBlobs(bobInput).map((b) => {
      const text = bobInput.slice(b.start, b.end);
      return [createHash("sha256").update(text).digest("hex"), Buffer.from(text, "latin1")] as const;
    }));
    for (const ref of bobRefs) assert.ok(bobColumns.has(ref), "every reference Bob received is a column of his own input");
    assert.equal(InputCache.assemble(bobFirst.job!.inputParts, bobColumns)!.input, bobInput,
      "his parts rebuild, from his own columns only, to his own job's input");
    assert.equal((await report(bobMac, bobWhole.job!, { kind: "ok", result: simulate(bobWhole.job!) })).json().outcome, "accepted");
    // And the other way: Ada's computer naming Bob's columns never gets Bob's run.
    const adaNext = await claimHolding(adaMac, [...bobColumns.keys()]);
    assert.notEqual(adaNext.job?.id, bobRun);
    if (adaNext.job) {
      assert.equal((await bearer(adaMac.token, "POST", `/api/compute/jobs/${adaNext.job.id}/release`,
        { attemptId: adaNext.job.attemptId })).statusCode, 200);
    }

    // The next setting: parts with references; rebuilt from the computer's own cache, it is the exact input.
    let offered = cache.offer();
    const second = await claimHolding(adaMac, [...offered.keys()]);
    assert.ok(second.job && second.job.input === undefined && Array.isArray(second.job.inputParts), "sent as parts");
    const rebuilt = InputCache.assemble(second.job.inputParts, offered)!;
    assert.ok(rebuilt.refs.length > 0);
    assert.equal(createHash("sha256").update(rebuilt.input).digest("hex"), second.job.inputSha256, "the rebuilt input has the job's hash");
    assert.ok(second.bytes * 10 < first.bytes, `the claim answer shrank from ${first.bytes} to ${second.bytes} bytes`);
    const job2 = { ...second.job, input: rebuilt.input };
    assert.equal((await report(adaMac, job2, { kind: "ok", result: simulate(job2) })).json().outcome, "accepted");
    const { rows: [stored] } = await query<{ metrics: unknown }>("SELECT metrics FROM backtests WHERE id = $1", [job2.id]);
    assert.deepStrictEqual(stored!.metrics, JSON.parse(JSON.stringify(simulateNative(decodeNativeInput(rebuilt.input)).metrics)));

    // A computer that cannot rebuild an input hands it back (not a lost attempt) and it waits again, in words.
    offered = cache.offer();
    const third = await claimHolding(adaMac, [...offered.keys()]);
    assert.ok(third.job && Array.isArray(third.job.inputParts));
    const back = await bearer(adaMac.token, "POST", `/api/compute/jobs/${third.job.id}/release`,
      { attemptId: third.job.attemptId, reason: "input_unreadable" });
    assert.equal(back.statusCode, 200, back.body);
    const { rows: [waiting] } = await query<{ status: string; compute_stage: string; compute_attempts: number }>(
      "SELECT status, compute_stage, compute_attempts FROM backtests WHERE id = $1", [third.job.id]);
    assert.deepStrictEqual(waiting, { status: "queued", compute_stage: resentNote(adaMac.name), compute_attempts: 0 });
    // Claimed again naming nothing (what the runner does next): the whole input, as an older runner gets it.
    const whole = await claimHolding(adaMac, []);
    assert.equal(whole.job?.id, third.job.id);
    assert.equal(typeof whole.job?.input, "string");
    assert.equal((await report(adaMac, whole.job!, { kind: "ok", result: simulate(whole.job!) })).json().outcome, "accepted");
  });

  await t.test("a device lost mid-run: the lease expires, the run waits again, the late result is refused", async () => {
    await clearQueue();
    const id = await queue(ada);
    const first = (await claim(adaMac))!;
    assert.equal(first.id, id);
    await query("UPDATE backtests SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [id]);
    const swept = await worker.sweepLostDeviceAttempts();
    assert.deepStrictEqual(swept.requeued, [id]);
    const waiting = await read(ada, id);
    assert.equal(waiting.status, "queued", "back in the queue for a computer — never for this server");
    assert.match(waiting.computeWaiting ?? "", /stopped reporting/);
    const second = (await claim(adaMac))!;
    assert.equal(second.id, id);
    assert.notEqual(second.attemptId, first.attemptId, "a new attempt");
    const late = await report(adaMac, first, { kind: "ok", result: simulate(first) });
    assert.equal(late.statusCode, 409);
    assert.equal((late.json() as { reason: string }).reason, "replaced");
    assert.equal((await beat(adaMac, first)).statusCode, 409, "the old attempt is told to stop");
    const res = await report(adaMac, second, { kind: "ok", result: simulate(second) });
    assert.equal((res.json() as { outcome: string }).outcome, "accepted");
    const { rows: [n] } = await query<{ compute_attempts: number }>("SELECT compute_attempts FROM backtests WHERE id = $1", [id]);
    assert.equal(n!.compute_attempts, 2);
  });

  await t.test("a run lost three times ends Interrupted in words instead of retrying for ever", async () => {
    await clearQueue();
    const id = await queue(ada);
    for (let i = 0; i < worker.MAX_DEVICE_ATTEMPTS; i++) {
      assert.equal((await claim(adaMac))!.id, id);
      await query("UPDATE backtests SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [id]);
      await worker.sweepStaleRuns();
    }
    const row = await read(ada, id);
    assert.equal(row.status, "error");
    assert.equal(row.endReason, "interrupted");
    assert.equal(row.error, worker.DEVICE_LOST_MESSAGE);
  });

  await t.test("a server restart does not take a run from a computer that is still beating; its result is accepted", async () => {
    await clearQueue();
    const id = await queue(ada);
    const job = (await claim(adaMac))!;
    // Older than the start-up sweep's three beats, inside the computer's lease.
    await query("UPDATE backtests SET heartbeat_at = now() - interval '30 seconds' WHERE id = $1", [id]);
    await worker.sweepAtStartup();
    assert.equal((await read(ada, id)).status, "running");
    assert.equal((await beat(adaMac, job)).statusCode, 200);
    const res = await report(adaMac, job, { kind: "ok", result: simulate(job) });
    assert.equal((res.json() as { outcome: string }).outcome, "accepted");
  });

  await t.test("cancel reaches the computer: the run ends at once, its beat says stop, its result is refused", async () => {
    await clearQueue();
    const id = await queue(ada);
    const job = (await claim(adaMac))!;
    const cancel = await call(ada.cookie, "POST", `/api/backtests/${id}/cancel`);
    assert.equal(cancel.statusCode, 200, cancel.body);
    let row = await read(ada, id);
    assert.equal(row.status, "error");
    assert.equal(row.endReason, "cancelled");
    const stop = await beat(adaMac, job);
    assert.equal(stop.statusCode, 409);
    assert.equal((stop.json() as { stop: string }).stop, "cancelled");
    const res = await report(adaMac, job, { kind: "ok", result: simulate(job) });
    assert.equal(res.statusCode, 409);
    assert.equal((res.json() as { reason: string }).reason, "cancelled");
    row = await read(ada, id);
    assert.equal(row.metrics, null, "nothing saved");
  });

  await t.test("a result for another input, a malformed result, a failure and an engine refusal", async () => {
    await clearQueue();
    let id = await queue(ada);
    let job = (await claim(adaMac))!;
    const wrong = await report(adaMac, job, { kind: "ok", result: simulate(job) }, "f".repeat(64));
    assert.equal((wrong.json() as { reason: string }).reason, "input_mismatch");
    assert.equal((await read(ada, id)).status, "running", "a mismatched report does not end the run");
    const bad = await report(adaMac, job, { kind: "ok", result: encodeWire({ metrics: {} }) });
    assert.equal(bad.statusCode, 409);
    assert.equal((bad.json() as { reason: string }).reason, "invalid");
    let row = await read(ada, id);
    assert.equal(row.status, "error");
    assert.match(row.error ?? "", /could not accept \(no metrics\)/);
    assert.equal(row.metrics, null);

    id = await queue(ada);
    job = (await claim(adaMac))!;
    const failed = await report(adaMac, job, { kind: "error", message: "no 1h data\nfor SIMUSDT" });
    assert.equal((failed.json() as { outcome: string }).outcome, "accepted");
    row = await read(ada, id);
    assert.equal(row.error, 'On your computer "Ada\'s Mac": no 1h data for SIMUSDT');

    id = await queue(ada);
    job = (await claim(adaMac))!;
    await report(adaMac, job, { kind: "error", message: "x", engineChanged: true });
    row = await read(ada, id);
    assert.equal(row.endReason, "interrupted");
    assert.match(row.error ?? "", /different version of the Trading Scene engine/);
  });

  await t.test("review L2: a result that names another engine, or none, is not stored", async () => {
    await clearQueue();
    let id = await queue(ada);
    let job = (await claim(adaMac))!;
    const none = await report(adaMac, job, { kind: "ok", result: simulate(job) }, job.inputSha256, null);
    assert.equal(none.statusCode, 400, none.body);
    assert.equal((await read(ada, id)).status, "running", "a malformed request changes nothing");
    const other = await report(adaMac, job, { kind: "ok", result: simulate(job) }, job.inputSha256,
      { ...nativeEngineIdentity(), code: "native:a-different-build" });
    assert.equal(other.statusCode, 409, other.body);
    assert.equal((other.json() as { reason: string }).reason, "engine_mismatch");
    const row = await read(ada, id);
    assert.equal(row.status, "error");
    assert.equal(row.endReason, "interrupted");
    assert.equal(row.metrics, null, "nothing saved");
    id = await queue(ada);
    job = (await claim(adaMac))!;
    assert.equal((await report(adaMac, job, { kind: "ok", result: simulate(job) })).statusCode, 200);
  });

  await t.test("review L1: a key revoked while its result was on the way, or a lease that ran out, stores nothing", async () => {
    await clearQueue();
    const spare = await enroll(ada, "Ada's spare Mac");
    const deviceJobs = await import("../src/compute/deviceJobs");
    const { rows: [account] } = await query<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [ada.id]);
    const device = { id: spare.id, userId: ada.id, name: spare.name, sessionVersion: account!.session_version };
    const quiet = { info: () => {}, error: () => {} };
    // Lease: no beat for longer than the lease (and no sweep yet) — the late result is refused.
    let id = await queue(ada);
    let job = (await claim(spare))!;
    await query("UPDATE backtests SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [id]);
    const late = await report(spare, job, { kind: "ok", result: simulate(job) });
    assert.equal(late.statusCode, 409, late.body);
    assert.equal((late.json() as { reason: string }).reason, "lease_expired");
    assert.equal((await read(ada, id)).metrics, null);
    await worker.sweepLostDeviceAttempts();
    assert.equal((await read(ada, id)).status, "queued", "the sweep gives it back to the queue");
    // Revoked after the request passed the gate (the body still uploading): the store refuses.
    await clearQueue();
    id = await queue(ada);
    job = (await claim(spare))!;
    await query("UPDATE ai_tokens SET revoked_at = now() WHERE id = $1", [spare.id]);
    const outcome = await deviceJobs.submitForDevice(device, job.id, job.attemptId, job.inputSha256,
      { kind: "ok", result: simulate(job), engine: nativeEngineIdentity() }, quiet);
    assert.deepStrictEqual(outcome, { outcome: "revoked" });
    const row = await read(ada, id);
    assert.equal(row.status, "running");
    assert.equal(row.metrics, null, "nothing saved");
    // The same for a sign-out-everywhere between the gate and the store.
    await query("UPDATE ai_tokens SET revoked_at = NULL WHERE id = $1", [spare.id]);
    const stale = { ...device, sessionVersion: device.sessionVersion - 1 };
    assert.deepStrictEqual(await deviceJobs.submitForDevice(stale, job.id, job.attemptId, job.inputSha256,
      { kind: "ok", result: simulate(job), engine: nativeEngineIdentity() }, quiet), { outcome: "revoked" });
    // With the key intact the same result is stored.
    assert.deepStrictEqual(await deviceJobs.submitForDevice(device, job.id, job.attemptId, job.inputSha256,
      { kind: "ok", result: simulate(job), engine: nativeEngineIdentity() }, quiet), { outcome: "accepted" });
    assert.equal((await call(ada.cookie, "DELETE", `/api/compute/devices/${spare.id}`)).statusCode, 200);
  });

  await t.test("review M3: a claim too large for this server to prepare ends in words, before any data is read", async () => {
    await clearQueue();
    const deviceJobs = await import("../src/compute/deviceJobs");
    const id = await queue(ada);
    // A period no account's request would be allowed (the request check is the first line; this is the claim's own).
    await query("UPDATE backtests SET start_time = '2000-01-01T00:00:00Z' WHERE id = $1", [id]);
    const { rows: [account] } = await query<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [ada.id]);
    const said: string[] = [];
    const recorder = { info: (_o: object, m: string) => { said.push(m); }, error: (_o: object, m: string) => { said.push(m); } };
    assert.equal(await deviceJobs.claimForDevice(
      { id: adaMac.id, userId: ada.id, name: adaMac.name, sessionVersion: account!.session_version }, recorder), null);
    const row = await read(ada, id);
    assert.equal(row.status, "error");
    // OWNER17:CMP-10 superseded "a run on your computers may simulate at most 100,000" (a search setting's bound):
    // one run on a computer has the single-run read bound this server uses for its own reads.
    assert.match(row.error ?? "", /a run on your computers may load at most [\d,]+ \(the limit SEARCH_MAX_CANDLES_PER_BACKTEST set on this server, which reads the data\)/);
    assert.deepStrictEqual(said, ["backtest claimed by a computer", "claim refused before its data was read: too large"],
      "nothing was read for it (prepareNativeRun logs every read)");
    assert.ok(deviceJobs.MAX_CLAIM_INPUT_BYTES >= deviceJobs.CLAIM_LIMITS.candlesPerSetting * 7 * 8 * 4 / 3,
      "the size bound holds a whole per-setting candle budget as Float64 columns in base64");
    const { CANDLES_PER_BACKTEST } = await import("../src/optimizer/searchLimits");
    assert.ok(deviceJobs.MAX_CLAIM_INPUT_BYTES >= CANDLES_PER_BACKTEST * 7 * 8 * 4 / 3, "and a whole single-run budget (CMP-10)");
  });

  await t.test("review M3: an account prepares at most a few claims at once; another account is not held", async () => {
    await clearQueue();
    const deviceJobs = await import("../src/compute/deviceJobs");
    const { rows: [account] } = await query<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [ada.id]);
    const device = { id: adaMac.id, userId: ada.id, name: adaMac.name, sessionVersion: account!.session_version };
    const quiet = { info: () => {}, error: () => {} };
    for (let i = 0; i <= deviceJobs.CLAIMS_PER_ACCOUNT; i++) await queue(ada);
    const bobRun = await queue(bob);
    // All at once: the slots are taken before the first await, so the extra one is "busy".
    const tries = Array.from({ length: deviceJobs.CLAIMS_PER_ACCOUNT + 1 }, () => deviceJobs.claimForDevice(device, quiet));
    const bobs = deviceJobs.claimForDevice({ id: bobMac.id, userId: bob.id, name: bobMac.name,
      sessionVersion: (await query<{ v: number }>("SELECT session_version AS v FROM users WHERE id = $1", [bob.id])).rows[0]!.v }, quiet);
    const got = await Promise.all(tries);
    assert.equal(got.filter((j) => j === "busy").length, 1, JSON.stringify(got.map((j) => typeof j === "string" ? j : j ? "job" : null)));
    assert.equal(got.filter((j) => j && j !== "busy").length, deviceJobs.CLAIMS_PER_ACCOUNT);
    const bobJob = await bobs;
    assert.ok(typeof bobJob === "object" && bobJob?.id === bobRun, "Bob's claim was not held by Ada's");
    assert.equal(deviceJobs.claimsPreparing(ada.id), 0, "every slot is given back");
  });

  await t.test("review F2: claims of every account together stay within what this server reads at once", async () => {
    await clearQueue();
    const deviceJobs = await import("../src/compute/deviceJobs");
    const { CANDLES_PER_BACKTEST } = await import("../src/optimizer/searchLimits");
    const { BACKTEST_MAX_CONCURRENT } = await import("../src/pine/runInWorker");
    assert.equal(deviceJobs.PREPARING_CANDLES_CAP, CANDLES_PER_BACKTEST * BACKTEST_MAX_CONCURRENT);
    // Two accounts x two maximal claims against a two-lane bound: two are prepared, two are handed back.
    const cap = 2 * CANDLES_PER_BACKTEST;
    const tries = [1, 2, 3, 4].map(() => deviceJobs.reservePreparation(CANDLES_PER_BACKTEST, cap));
    assert.deepEqual(tries, [true, true, false, false]);
    deviceJobs.releasePreparation(2 * CANDLES_PER_BACKTEST);
    assert.equal(deviceJobs.candlesPreparing(), 0);
    assert.equal(deviceJobs.reservePreparation(cap * 10, cap), true, "one claim alone is always allowed");
    deviceJobs.releasePreparation(cap * 10);

    // Through the route: Ada's maximal claims fill the bound; Bob's computer is told to ask again, his run waits unharmed.
    const bobRun = await queue(bob);
    for (let filled = 0; filled < deviceJobs.PREPARING_CANDLES_CAP;) {
      assert.ok(deviceJobs.reservePreparation(CANDLES_PER_BACKTEST));
      filled += CANDLES_PER_BACKTEST;
    }
    try {
      const busy = await bearer(bobMac.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() });
      assert.equal(busy.statusCode, 429, busy.body);
      assert.equal((busy.json() as { code: string }).code, "server_busy");
      const { rows: [row] } = await query<{ status: string; compute_attempts: number; compute_stage: string | null; compute_attempt_id: string | null }>(
        "SELECT status, compute_attempts, compute_stage, compute_attempt_id FROM backtests WHERE id = $1", [bobRun]);
      assert.deepEqual(row, { status: "queued", compute_attempts: 0, compute_stage: null, compute_attempt_id: null },
        "handed back as a stopped computer's run is: not a lost attempt");
    } finally {
      deviceJobs.releasePreparation(deviceJobs.PREPARING_CANDLES_CAP);
    }
    assert.equal(deviceJobs.candlesPreparing(), 0, "a refused claim reserves nothing");
    const job = await claim(bobMac);
    assert.equal(job?.id, bobRun, "once room is free the run is taken");
    assert.equal(deviceJobs.candlesPreparing(), 0, "a finished preparation gives its room back");
  });

  // OWNER17:ACCT-A superseded policy: "the owner stays uncapped". New regression: the owner account has the same 20.
  await t.test("recheck R2: hosted control only — each account has its own 20 and no shared cap; the owner account too", async () => {
    await clearQueue();
    const routes = await import("../src/api/routes/backtests");
    const cap = routes.ACCOUNT_MAX_ACTIVE_BACKTESTS;
    // Three standard accounts with no computer, full: at a local server's shared cap (3 x 20) everyone else would be refused.
    for (let i = 0; i < 3; i += 1) {
      const filler = await signup(`filler${i}@example.com`);
      for (let k = 0; k < cap; k += 1) assert.equal((await call(filler.cookie, "POST", "/api/backtests", simBacktestBody())).statusCode, 201);
      if (i === 0) {
        const over = await call(filler.cookie, "POST", "/api/backtests", simBacktestBody());
        assert.equal(over.statusCode, 429, "a standard account keeps its own 20");
        assert.match((over.json() as { error: string }).error, new RegExp(`already has ${cap} backtests waiting or running`));
      }
    }
    const another = await call(bob.cookie, "POST", "/api/backtests", simBacktestBody());
    assert.equal(another.statusCode, 201, `no shared cap on a hosted-control server: ${another.body}`);
    // The owner account (an administrator) is held to the same 20 as every account.
    const owner = await signup("owner@example.com");
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [owner.id]);
    for (let k = 0; k < cap; k += 1) {
      const r = await call(owner.cookie, "POST", "/api/backtests", simBacktestBody());
      assert.equal(r.statusCode, 201, `owner market ${k + 1}: ${r.body}`);
    }
    const ownerOver = await call(owner.cookie, "POST", "/api/backtests", simBacktestBody());
    assert.equal(ownerOver.statusCode, 429, "the owner account keeps the same 20 as any account");
    assert.match((ownerOver.json() as { error: string }).error, new RegExp(`already has ${cap} backtests waiting or running`));
    await clearQueue();
  });

  await t.test("a run with no owning account is never offered to any computer", async () => {
    await clearQueue();
    const { rows: [s] } = await query<{ id: number }>("SELECT id FROM strategies WHERE key = 'ma_rr_v9'");
    const unowned = await repo.createBacktest({ strategyId: s!.id, symbol: "SIMUSDT", timeframe: "1h",
      startTime: Date.parse("2026-10-01T00:00:00Z"), endTime: Date.parse("2026-10-05T00:00:00Z"), params: {},
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2 });
    assert.equal(await claim(adaMac), null);
    assert.equal(await claim(bobMac), null);
    const states = await worker.jobStates([unowned.id]);
    assert.match(states.get(unowned.id)!.computeWaiting ?? "", /no owning account/);
  });

  // OWNER17:ACCT-A recheck N2: what no computer claim would take is refused at submission, in words.
  /*
   * OWNER17:CMP-10 supersedes "a run on your computers may simulate at most
   * 100,000 bars" (a search setting's limit applied to a single run): one run
   * on a computer now has the same single-run bound as on a server that runs
   * research itself, so a 120-day 1m run is accepted; one over that bound is
   * still refused at submission, and nothing is queued.
   */
  await t.test("hosted control only: one run has the single-run bound (not a search setting's); over it, refused at submission", async () => {
    await clearQueue();
    const end = Date.parse(String(simBacktestBody().endTime));
    const accepted = await call(ada.cookie, "POST", "/api/backtests",
      simBacktestBody({ timeframe: "1m", startTime: new Date(end - 120 * 86_400_000).toISOString() }));
    assert.equal(accepted.statusCode, 201, accepted.body);
    await clearQueue();
    const before = (await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests")).rows[0]!.n;
    const res = await call(ada.cookie, "POST", "/api/backtests",
      simBacktestBody({ timeframe: "1m", startTime: new Date(end - 1500 * 86_400_000).toISOString() }));
    assert.equal(res.statusCode, 400, res.body);
    assert.match((res.json() as { error: string }).error, /allows at most [\d,]+ \(the limit SEARCH_MAX_CANDLES_PER_BACKTEST set on this server\)/);
    assert.equal((await query<{ n: number }>("SELECT count(*)::int AS n FROM backtests")).rows[0]!.n, before, "nothing was queued");
  });

  // OWNER17:ACCT-A review L1: a Stress window now carries its analysis's owner.
  await t.test("a Stress window is offered only to its owner's computer, and its result is checked like any run", async () => {
    await clearQueue();
    const stressRepo = await import("../src/repositories/stress");
    const source = await queue(ada);
    const { rows: [src] } = await query<{ strategy_id: number }>("SELECT strategy_id FROM backtests WHERE id = $1", [source]);
    await clearQueue();
    const analysis = await stressRepo.createStressRun({
      strategyId: src!.strategy_id, configId: null, sourceBacktestId: null, symbol: "SIMUSDT", timeframe: "1h", params: {},
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, benchmarkSymbol: "SIMUSDT", benchmarkInterval: "1h",
      discovery: {} as never, windows: [], ownerUserId: ada.id,
    });
    const { rows: [w] } = await query<{ id: string }>(
      `INSERT INTO backtests (strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct,
         slippage_ticks, status, stress_run_id, owner_user_id)
       SELECT strategy_id, symbol, timeframe, start_time, end_time, params, initial_capital, commission_pct, slippage_ticks,
              'queued', $2, $3 FROM backtests WHERE id = $1 RETURNING id`, [source, analysis.id, ada.id]);
    assert.equal(await claim(bobMac), null, "Bob's computer is not offered Ada's window");
    const job = (await claim(adaMac))!;
    assert.equal(job.id, w!.id, "Ada's computer takes her own window");
    // The same attempt and input check as every computer result: a wrong input digest is refused.
    assert.notEqual((await report(adaMac, job, { kind: "ok", result: simulate(job) }, "0".repeat(64))).statusCode, 200);
    const done = await report(adaMac, job, { kind: "ok", result: simulate(job) });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal((await read(ada, w!.id)).status, "done");
    assert.equal((await call(bob.cookie, "GET", `/api/backtests/${w!.id}`)).statusCode, 404);
  });

  await t.test("revocation: the key stops working at once and the computer's run goes back to the queue", async () => {
    await clearQueue();
    const id = await queue(ada);
    const job = (await claim(adaMac))!;
    const gone = await call(ada.cookie, "DELETE", `/api/compute/devices/${adaMac.id}`);
    assert.equal(gone.statusCode, 200, gone.body);
    assert.equal((gone.json() as { released: number }).released, 1);
    assert.equal((await read(ada, id)).status, "queued");
    assert.equal((await bearer(adaMac.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() })).statusCode, 401);
    assert.equal((await beat(adaMac, job)).statusCode, 401);
    assert.equal((await report(adaMac, job, { kind: "ok", result: simulate(job) })).statusCode, 401);
    assert.equal((await call(bob.cookie, "DELETE", `/api/compute/devices/${adaMac.id}`)).statusCode, 404);
    assert.equal((await call(ada.cookie, "DELETE", `/api/compute/devices/${bobMac.id}`)).statusCode, 404,
      "an account cannot disconnect another account's computer");
    const replacement = await enroll(ada, "Ada's other Mac");
    const resumed = (await claim(replacement))!;
    assert.equal(resumed.id, id, "another of Ada's computers takes it");
    const res = await report(replacement, resumed, { kind: "ok", result: simulate(resumed) });
    assert.equal((res.json() as { outcome: string }).outcome, "accepted");
  });

  await t.test("signing out everywhere ends every computer's key too", async () => {
    const mac = await enroll(bob, "Bob's laptop");
    assert.equal((await bearer(mac.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() })).statusCode, 200);
    await query("UPDATE users SET session_version = session_version + 1 WHERE id = $1", [bob.id]);
    assert.equal((await bearer(mac.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() })).statusCode, 401);
  });
});
