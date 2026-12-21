/**
 * OWNER17:CMP-08 — what the owner sees while research runs on their own
 * computers, through the real API, session gate and token gate, against a
 * real PostgreSQL (its own database), on a hosted-control-only server.
 *
 *  - a computer's reports are bounded and batched (one row per computer, at
 *    most every 15 s; a malformed sample is dropped);
 *  - computers have their own per-account cap, apart from AI connections;
 *  - the Computers list (the routes the page uses): online, engine check,
 *    runner, latest sample, work; enrolment and disconnect; owner isolation;
 *  - a search's activity: waiting (no computer / offline / refused engine /
 *    online but not taken), running on your computer with its sample, stale,
 *    completed with a measured rate, and another account's computers never
 *    listed;
 *  - a stopping computer hands its run back (attempt not counted).
 *
 * DATA: SYNTHETIC FIXTURE candles for the invented SIMUSDT (`support/computeSeed.ts`).
 */
process.env.COMPUTE_EXECUTION = "devices";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_compute_reporting`;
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

test("reporting on the account's own computers", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const { config } = await import("../src/config");
  const { buildServer } = await import("../src/api/server");
  const { useEmailTransportForTests } = await import("../src/email/mailer");
  const { bearerFailureLimiter, loginLimiter, stepUpLimiter } = await import("../src/security/rateLimit");
  const { MAX_ACTIVE_AI_TOKENS, MAX_COMPUTE_DEVICES } = await import("../src/security/aiTokens");
  const { simulateNative, nativeEngineIdentity } = await import("../src/engine/nativeRun");
  const { decodeNativeInput, encodeWire } = await import("../src/compute/wire");
  const { REPORT_EVERY_MS } = await import("../src/compute/telemetry");
  const { seedSimMarket, simBacktestBody } = await import("./support/computeSeed");

  after(() => closePool());
  await migrate();
  await seedSimMarket((text, params) => query(text, params));

  const previous = { authEnabled: config.authEnabled, sessionSecret: config.sessionSecret, allowSignups: config.allowSignups,
    emailFrom: config.emailFrom, cookieSecure: config.cookieSecure };
  Object.assign(config, { authEnabled: true, sessionSecret: "compute-reporting-test-session-secret-0000000",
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
  const enrollRes = (who: { id: string; cookie: string }, name: string) => {
    stepUpLimiter.reset(who.id);
    return call(who.cookie, "POST", "/api/compute/devices", { name, credential: { password: PASSWORD } });
  };
  const enroll = async (who: { id: string; cookie: string }, name: string) => {
    const res = await enrollRes(who, name);
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { token: string; device: { id: string } };
    return { token: body.token, id: body.device.id, name };
  };
  const SAMPLE = { cpuPct: 37.5, load1: 2.25, cores: 8, memFreeMb: 4096, memTotalMb: 16384, lanes: 2, busyLanes: 1 };
  const reportBody = (sample: object = SAMPLE) => ({ sample, runner: "node v22.11.0 · darwin arm64" });
  type Job = { id: string; attemptId: string; input: string; inputSha256: string };
  const claim = async (device: { token: string }, report: object | undefined = reportBody()) => {
    const res = await bearer(device.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity(), ...(report ? { report } : {}) });
    assert.equal(res.statusCode, 200, res.body);
    return (res.json() as { job: Job | null }).job;
  };
  const simulate = (job: Job) => encodeWire(simulateNative(decodeNativeInput(job.input)));
  const submit = (device: { token: string }, job: Job) => bearer(device.token, "POST", `/api/compute/jobs/${job.id}/result`,
    { attemptId: job.attemptId, inputSha256: job.inputSha256, outcome: { kind: "ok", result: simulate(job) }, engine: nativeEngineIdentity() });
  const clearQueue = () => query("UPDATE backtests SET status = 'done' WHERE status IN ('queued', 'running')");
  /** Make every stored report older than the batching period, as if time had passed. */
  const ageReports = (seconds: number) => query(
    "UPDATE compute_device_reports SET reported_at = now() - make_interval(secs => $1)", [seconds]);
  type Computer = { id: string; name: string; online: boolean; authorized: boolean; status: string; sample: typeof SAMPLE | null;
    runner: string | null; engineMatch: boolean | null; pineMatch?: boolean | null; running: number; finished: number; lastSeenAt: string | null; reportedAt: string | null };
  const computers = async (who: { cookie: string }) => {
    const res = await call(who.cookie, "GET", "/api/compute/devices");
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { mode: string; limit: number; devices: Computer[] };
  };
  type Activity = { stage: string; sentence: string; updatedAt: string; stale: string | null; elapsedMs: number; retried: number;
    perMinute: number | null; etaMs: number | null; measuredOver: number; mode: string; server: unknown;
    computers: { id: string; name: string; online: boolean; working: number; finished: number; sample: typeof SAMPLE | null }[] };
  const startSearch = async (who: { cookie: string }, values = [0.85, 1.1]) => {
    const body = simBacktestBody();
    const res = await call(who.cookie, "POST", "/api/optimizer/runs", {
      strategyKey: body.strategyKey, symbol: body.symbol, timeframe: body.timeframe, startTime: body.startTime,
      endTime: body.endTime, baseParams: body.params, varied: [{ key: "touchAtrMult", values }], budget: values.length,
    });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { run: { id: string } }).run.id;
  };
  const activity = async (who: { cookie: string }, id: string) => {
    const res = await call(who.cookie, "GET", `/api/optimizer/runs/${id}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 400));
    return (res.json() as { activity: Activity }).activity;
  };

  const ada = await signup("ada@example.com");
  const bob = await signup("bob@example.com");

  await t.test("a search with no computer connected says so, in words, and never claims progress", async () => {
    const id = await startSearch(ada);
    const a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /none is connected yet/);
    assert.match(a.sentence, /Research → Computers/);
    assert.equal(a.perMinute, null);
    assert.equal(a.etaMs, null, "no estimate without measured work");
    assert.deepStrictEqual(a.computers, []);
    assert.equal(a.server, null, "a hosted-control server does not describe itself as a worker");
    assert.ok(Date.parse(a.updatedAt) > 0);
    await call(ada.cookie, "POST", `/api/optimizer/runs/${id}/cancel`, {});
  });

  let adaMac!: Awaited<ReturnType<typeof enroll>>;
  let bobMac!: Awaited<ReturnType<typeof enroll>>;

  await t.test("computers have their own cap per account; AI connections do not use it up, nor the reverse", async () => {
    for (let k = 0; k < MAX_ACTIVE_AI_TOKENS; k += 1) {
      stepUpLimiter.reset(bob.id);
      const ai = await call(bob.cookie, "POST", "/api/auth/ai-connections", { name: `Claude ${k}`, access: "look", credential: { password: PASSWORD } });
      assert.equal(ai.statusCode, 201, ai.body);
    }
    stepUpLimiter.reset(bob.id);
    const eleventhAi = await call(bob.cookie, "POST", "/api/auth/ai-connections", { name: "one more", access: "look", credential: { password: PASSWORD } });
    assert.equal(eleventhAi.statusCode, 409, "the AI-connection cap still holds");
    const macs = [];
    for (let k = 0; k < MAX_COMPUTE_DEVICES; k += 1) macs.push(await enroll(bob, `Bob computer ${k}`));
    const over = await enrollRes(bob, "one too many");
    assert.equal(over.statusCode, 409, over.body);
    assert.equal((over.json() as { code: string }).code, "too_many_computers");
    assert.match((over.json() as { error: string }).error, new RegExp(`${MAX_COMPUTE_DEVICES} working computers`));
    // Disconnecting one computer frees a computer's place (and AI connections are still full).
    assert.equal((await call(bob.cookie, "DELETE", `/api/compute/devices/${macs[0]!.id}`)).statusCode, 200);
    bobMac = await enroll(bob, "Bob's Mac");
    for (const m of macs.slice(1)) assert.equal((await call(bob.cookie, "DELETE", `/api/compute/devices/${m.id}`)).statusCode, 200);
    const list = await computers(bob);
    assert.equal(list.limit, MAX_COMPUTE_DEVICES);
    assert.deepStrictEqual(list.devices.map((d) => d.name), ["Bob's Mac"], "disconnected computers are not listed");
    // The same for every account: Ada (an ordinary account like Bob) gets her own places.
    adaMac = await enroll(ada, "Ada's Mac");
  });

  await t.test("a computer's reports are bounded and batched: one row per computer, at most every 15 s", async () => {
    await clearQueue();
    assert.equal(REPORT_EVERY_MS, 15_000);
    for (let k = 0; k < 6; k += 1) await claim(adaMac, reportBody({ ...SAMPLE, cpuPct: 10 + k }));
    let { rows } = await query<{ n: number }>("SELECT count(*)::int AS n FROM compute_device_reports WHERE device_id = $1", [adaMac.id]);
    assert.equal(rows[0]!.n, 1, "one row per computer, replaced in place");
    const first = (await computers(ada)).devices[0]!;
    assert.equal(first.sample?.cpuPct, 10, "polls inside the period do not write");
    assert.equal(first.online, true);
    assert.equal(first.engineMatch, true);
    // R25 review: this claim stated no Pine engine — listed as native runs only.
    assert.equal(first.pineMatch, false);
    const { runnerEngine } = await import("../src/compute/deviceRunner");
    await bearer(adaMac.token, "POST", "/api/compute/claim", { engine: runnerEngine(), take: false });
    assert.equal((await computers(ada)).devices[0]!.pineMatch, true, "a claim on this site's Pine engine clears it");
    assert.equal(first.runner, "node v22.11.0 · darwin arm64");
    await ageReports(20);
    await claim(adaMac, reportBody({ ...SAMPLE, cpuPct: 55, injected: "x".repeat(10_000) }));
    const second = (await computers(ada)).devices[0]!;
    assert.equal(second.sample?.cpuPct, 55, "after the period the next report is stored");
    assert.ok(!JSON.stringify(second.sample).includes("injected"), "unknown keys are not stored");
    // Malformed: dropped, never stored as given.
    await ageReports(20);
    await claim(adaMac, { sample: { ...SAMPLE, cpuPct: 400 }, runner: "x\u0000".repeat(200) });
    ({ rows } = await query<{ n: number }>("SELECT count(*)::int AS n FROM compute_device_reports"));
    assert.equal(rows[0]!.n, 1, "only computers that reported have a row");
    const third = (await computers(ada)).devices[0]!;
    assert.equal(third.sample, null, "an out-of-range sample is dropped");
    assert.ok((third.runner ?? "").length <= 80);
    // Review LOW-2: the Computers list reads backtests by computer through an index.
    const idx = await query("SELECT 1 FROM pg_indexes WHERE tablename = 'backtests' AND indexname = 'backtests_compute_device_idx'");
    assert.equal(idx.rows.length, 1);
    // A claim with no report at all still works.
    assert.equal(await claim(adaMac, undefined), null);
  });

  await t.test("offline and refused computers are marked; another account never sees them", async () => {
    await clearQueue();
    await ageReports(120);
    const id = await startSearch(ada);
    let a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /none of your connected computers has reported in the last minute/);
    assert.deepStrictEqual(a.computers.map((c) => [c.name, c.online, c.working]), [["Ada's Mac", false, 0]]);
    assert.equal((await computers(ada)).devices[0]!.online, false, "offline after three report periods without a report");
    // A computer on another engine is refused, and the search says which and why.
    const refused = await bearer(adaMac.token, "POST", "/api/compute/claim", { engine: { code: "x", corrections: "y", merge: "z" } });
    assert.equal(refused.statusCode, 409);
    assert.equal((await computers(ada)).devices[0]!.engineMatch, false);
    assert.equal((await computers(ada)).devices[0]!.pineMatch, null, "no Pine verdict for a refused engine");
    a = await activity(ada, id);
    assert.match(a.sentence, /"Ada's Mac" runs a different engine version/);
    // OWNER17:CMP-09: a real runner's refused claim carries its report, so the computer is online;
    // the search must still say it was refused, not that an online computer has not taken it yet.
    const refusedOnline = await bearer(adaMac.token, "POST", "/api/compute/claim",
      { engine: { code: "x", corrections: "y", merge: "z" }, report: reportBody() });
    assert.equal(refusedOnline.statusCode, 409);
    assert.equal((await computers(ada)).devices[0]!.online, true, "it reported with its refused claim");
    a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /"Ada's Mac" runs a different engine version/);
    assert.doesNotMatch(a.sentence, /online but none has taken/);
    assert.equal(a.etaMs, null);
    await ageReports(120);
    // Bob: his own computer only, never Ada's; Ada's search is not found for him.
    const bobs = await computers(bob);
    assert.ok(bobs.devices.every((d) => d.id !== adaMac.id));
    assert.equal((await call(bob.cookie, "GET", `/api/optimizer/runs/${id}`)).statusCode, 404);
    assert.equal((await call(bob.cookie, "DELETE", `/api/compute/devices/${adaMac.id}`)).statusCode, 404);
    // Bob's computer, online, is not listed among Ada's search's computers.
    await claim(bobMac);
    a = await activity(ada, id);
    assert.ok(a.computers.every((c) => c.id !== bobMac.id), "another account's computer is never shown on this search");
    await call(ada.cookie, "POST", `/api/optimizer/runs/${id}/cancel`, {});
  });

  await t.test("CMP-09 LOW-1: one refused and one good computer online — the sentence names the refused one", async () => {
    await clearQueue();
    await ageReports(120);
    const laptop = await enroll(ada, "Ada's laptop");
    const id = await startSearch(ada);
    const engine = { code: "x", corrections: "y", merge: "z" };
    assert.equal((await bearer(adaMac.token, "POST", "/api/compute/claim", { engine, report: reportBody() })).statusCode, 409);
    // The laptop reports in without taking a setting, on the site's engine.
    assert.equal((await bearer(laptop.token, "POST", "/api/compute/claim", { engine, report: reportBody() })).statusCode, 409);
    await query("UPDATE compute_device_reports SET engine_match = true WHERE device_id = $1", [laptop.id]);
    const a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /1 computer of yours is online but none has taken this search yet/);
    assert.match(a.sentence, /"Ada's Mac" was refused for running a different engine version than this site/);
    assert.doesNotMatch(a.sentence, /"Ada's laptop" was refused/);
    await call(ada.cookie, "POST", `/api/optimizer/runs/${id}/cancel`, {});
    assert.equal((await call(ada.cookie, "DELETE", `/api/compute/devices/${laptop.id}`)).statusCode, 200);
    await ageReports(120);
  });

  await t.test("running on your computer: assigned, its sample, stale when silent, completed with a measured rate", async () => {
    await clearQueue();
    await ageReports(120);
    const id = await startSearch(ada, [0.8, 0.9, 1.0, 1.1]);
    // Online, but nothing taken yet: online is not "working".
    await bearer(adaMac.token, "POST", "/api/compute/claim", { engine: { code: "x", corrections: "y", merge: "z" }, report: reportBody() });
    await query("UPDATE compute_device_reports SET engine_match = true");
    let a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /1 computer of yours is online but none has taken this search yet/);
    assert.deepStrictEqual(a.computers.map((c) => [c.online, c.working, c.finished]), [[true, 0, 0]]);

    const job = (await claim(adaMac))!;
    const beat = await bearer(adaMac.token, "POST", `/api/compute/jobs/${job.id}/heartbeat`,
      { attemptId: job.attemptId, stage: "simulating", report: reportBody() });
    assert.equal(beat.statusCode, 200, beat.body);
    a = await activity(ada, id);
    assert.equal(a.stage, "running");
    assert.match(a.sentence, /Running 1 setting on your computer "Ada's Mac" \(1\)\. 0 settings of 4 tested, 3 waiting/);
    assert.deepStrictEqual(a.computers.map((c) => [c.name, c.working]), [["Ada's Mac", 1]]);
    assert.equal(a.computers[0]!.sample?.cores, 8);
    assert.equal(a.stale, null);
    assert.equal(a.etaMs, null);
    // The single run's own state says the stage too.
    const one = (await call(ada.cookie, "GET", `/api/backtests/${job.id}`)).json() as { computeStage: string; computeDevice: string; computeAttempts: number };
    assert.deepStrictEqual([one.computeStage, one.computeDevice, one.computeAttempts], ["simulating", "Ada's Mac", 1]);
    // Silent for longer than three beats: marked stale, with what happens next.
    await query("UPDATE backtests SET heartbeat_at = now() - interval '30 seconds' WHERE id = $1", [job.id]);
    a = await activity(ada, id);
    assert.match(a.stale ?? "", /No report from the computer for 30 s\. If it stays silent for 60 s in all/);
    assert.equal((await submit(adaMac, job)).statusCode, 200, "inside its 60 s lease the result is still taken");
    for (;;) {
      const next = await claim(adaMac);
      if (!next) break;
      assert.equal((await submit(adaMac, next)).statusCode, 200);
    }
    // Spread the finishes over a measured minute so the rate is a real figure.
    await query(`UPDATE backtests SET started_at = now() - interval '60 seconds',
                   finished_at = now() - make_interval(secs => 60 - 20 * optimization_ordinal)
                  WHERE optimization_run_id = $1`, [id]);
    a = await activity(ada, id);
    assert.equal(a.stage, "completed");
    assert.match(a.sentence, /Completed: 4 settings of 4 tested\./);
    assert.equal(a.measuredOver, 4);
    assert.ok(a.perMinute !== null && a.perMinute > 0, "a rate measured from four finished settings");
    assert.equal(a.etaMs, null, "nothing left: no ETA");
    assert.deepStrictEqual(a.computers.map((c) => [c.name, c.working, c.finished]), [["Ada's Mac", 0, 4]]);
    const mine = (await computers(ada)).devices[0]!;
    assert.equal(mine.finished >= 4, true);
  });

  await t.test("a stopping computer hands its run back at once; the attempt is not counted; only its holder may", async () => {
    await clearQueue();
    const res = await call(ada.cookie, "POST", "/api/backtests", simBacktestBody());
    const id = (res.json() as { id: string }).id;
    const job = (await claim(adaMac))!;
    assert.equal(job.id, id);
    const byBob = await bearer(bobMac.token, "POST", `/api/compute/jobs/${id}/release`, { attemptId: job.attemptId });
    assert.equal(byBob.statusCode, 404, "another account's computer cannot touch it");
    const bad = await bearer(adaMac.token, "POST", `/api/compute/jobs/${id}/release`, {});
    assert.equal(bad.statusCode, 400);
    const bySession = await call(ada.cookie, "POST", `/api/compute/jobs/${id}/release`, { attemptId: job.attemptId });
    assert.equal(bySession.statusCode, 403, "a browser session is not a computer");
    const released = await bearer(adaMac.token, "POST", `/api/compute/jobs/${id}/release`, { attemptId: job.attemptId });
    assert.equal(released.statusCode, 200, released.body);
    assert.deepStrictEqual(released.json(), { released: true });
    const row = (await call(ada.cookie, "GET", `/api/backtests/${id}`)).json() as { status: string; computeWaiting: string; computeAttempts: number };
    assert.equal(row.status, "queued");
    assert.equal(row.computeAttempts, 0, "a graceful stop does not count towards the lost-computer limit");
    assert.match(row.computeWaiting, /Your computer "Ada's Mac" was stopped before it finished this, so it is waiting/);
    const again = await bearer(adaMac.token, "POST", `/api/compute/jobs/${id}/release`, { attemptId: job.attemptId });
    assert.deepStrictEqual(again.json(), { released: false, stop: "replaced" }, "a stale attempt releases nothing");
    const next = (await claim(adaMac))!;
    assert.equal(next.id, id, "it is taken again");
    assert.equal((await submit(adaMac, next)).statusCode, 200);
  });

  await t.test("review M2: no time estimate once nothing is being worked on, whatever the past rate", async () => {
    await clearQueue();
    const id = await startSearch(ada, [0.8, 0.9, 1.0, 1.1, 1.2]);
    for (let k = 0; k < 3; k += 1) {
      const job = (await claim(adaMac))!;
      assert.equal((await submit(adaMac, job)).statusCode, 200);
    }
    await query(`UPDATE backtests SET started_at = now() - interval '90 seconds',
                   finished_at = now() - make_interval(secs => 90 - 20 * optimization_ordinal)
                  WHERE optimization_run_id = $1 AND status = 'done'`, [id]);
    // Working now: one setting held, beating — the measured rate supports an estimate.
    const held = (await claim(adaMac))!;
    await bearer(adaMac.token, "POST", `/api/compute/jobs/${held.id}/heartbeat`, { attemptId: held.attemptId, stage: "simulating" });
    let a = await activity(ada, id);
    assert.equal(a.stage, "running");
    assert.ok(a.perMinute !== null && a.etaMs !== null && a.etaMs > 0, "an estimate while settings are being worked on");
    // Gone quiet: stale, so no estimate.
    await query("UPDATE backtests SET heartbeat_at = now() - interval '30 seconds' WHERE id = $1", [held.id]);
    a = await activity(ada, id);
    assert.ok(a.stale);
    assert.equal(a.etaMs, null, "a stale search promises no time left");
    // The computer is lost (its lease swept) and every computer is offline: waiting, no estimate.
    await query("UPDATE backtests SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [held.id]);
    await ageReports(120);
    a = await activity(ada, id);
    assert.equal(a.stage, "waiting_computer");
    assert.match(a.sentence, /Waiting for a computer/);
    assert.equal(a.measuredOver, 3);
    assert.ok(a.perMinute !== null, "the past rate is still reported as measured");
    assert.equal(a.etaMs, null, "no estimate while waiting for a computer");
    await call(ada.cookie, "POST", `/api/optimizer/runs/${id}/cancel`, {});
  });

  await t.test("review LOW-1: hand-backs of one run are bounded; it then ends Interrupted in words", async () => {
    await clearQueue();
    const res = await call(ada.cookie, "POST", "/api/backtests", simBacktestBody());
    const id = (res.json() as { id: string }).id;
    const answers: unknown[] = [];
    for (let k = 0; k < 10; k += 1) {
      const job = await claim(adaMac);
      if (!job) break;
      assert.equal(job.id, id);
      const r = await bearer(adaMac.token, "POST", `/api/compute/jobs/${id}/release`, { attemptId: job.attemptId });
      answers.push(r.json());
      if (k < 3) {
        const { rows } = await query<{ compute_attempts: number }>("SELECT compute_attempts FROM backtests WHERE id = $1", [id]);
        assert.equal(rows[0]!.compute_attempts, 0, "the first hand-backs are free");
      }
    }
    assert.deepStrictEqual(answers.slice(0, 5), Array(5).fill({ released: true }));
    assert.deepStrictEqual(answers[5], { released: true, ended: "interrupted" });
    assert.equal(answers.length, 6, "never offered again after that");
    const row = (await call(ada.cookie, "GET", `/api/backtests/${id}`)).json() as { status: string; endReason: string; error: string };
    assert.deepStrictEqual([row.status, row.endReason], ["error", "interrupted"]);
    assert.match(row.error, /^Interrupted: the computers that took this run were stopped, or stopped reporting, before finishing it too many times/);
  });

  await t.test("disconnect from the Computers list: listed no more, its key refused", async () => {
    const extra = await enroll(ada, "Ada's laptop");
    assert.ok((await computers(ada)).devices.some((d) => d.id === extra.id));
    assert.equal((await call(ada.cookie, "DELETE", `/api/compute/devices/${extra.id}`)).statusCode, 200);
    assert.ok(!(await computers(ada)).devices.some((d) => d.id === extra.id));
    assert.equal((await bearer(extra.token, "POST", "/api/compute/claim", { engine: nativeEngineIdentity() })).statusCode, 401);
  });
});
