/* eslint-disable @typescript-eslint/no-explicit-any -- end-to-end script over untrusted HTTP JSON; assertions check every field it uses */
/**
 * R25 — Compute Helper lifecycle, end to end, with REAL separate processes.
 *
 *   cd platform/backend
 *   E2E_ALLOW_DB=r25_compute DATABASE_URL=postgres://postgres@127.0.0.1:5433/r25_compute \
 *     node --no-maglev --env-file=tests/test.env --import tsx scripts/compute_helpers_e2e.ts
 *
 * What it does (every helper is its own OS process, started from its OWN copy
 * of the backend source in its own directory, with its own HOME, key file and
 * a minimal environment — no DATABASE_URL, no secrets; the closest this one Mac
 * gets to "another computer"):
 *
 *   0. migrates the named LOCAL test database and stores SYNTHETIC FIXTURE
 *      candles (SIMUSDT, `tests/support/computeSeed.ts`; never market data);
 *   1. starts a hosted-control-only backend (COMPUTE_EXECUTION=devices: it never
 *      simulates itself) on 127.0.0.1:$E2E_PORT (default 4120);
 *   2. enrols helpers (POST /api/compute/devices), writes each key chmod 600;
 *   3. checks the key's scope: it reaches only the compute routes;
 *   4. A: one helper runs an N-setting optimization (the single-worker baseline);
 *      B: two helpers run the same search — every setting's metrics, equity
 *         curve and trades must equal A's exactly; wall time compared;
 *      C: SIGKILL one helper mid-search, restart it — results still equal A;
 *      D: cancel a search mid-run — it ends cancelled, nothing left running;
 *      E: a helper on a DIFFERENT engine (one engine file edited in its copy,
 *         as an outdated install would be) is refused and exits with code 2;
 *         the Computers list marks it engineMatch=false;
 *      E2: a helper whose Pine engine alone is older keeps taking native runs
 *         and logs once that it takes native runs only;
 *      G: SIGTERM a busy helper — exits 0, run finished or handed back;
 *      H: kill and restart the SERVER while helpers hold runs — they wait, resend, results identical;
 *      F: disconnect (revoke) a running helper — it exits with code 2; the
 *         list shows it disconnected.
 *
 * E2E_MODE=local instead runs this server's own queue too (COMPUTE_EXECUTION=local):
 * server alone, server + one helper, server + two helpers — split and identical.
 *
 * Same Mac ≠ separate machines: this proves the protocol, isolation and
 * correctness over real HTTP between real processes, not network/OS
 * differences between physical computers (docs/COMPUTE_HELPER.md, owner test).
 *
 * Refuses any database that is not on 127.0.0.1:5433, the preview DB, and any whose name does not say
 * test/e2e unless E2E_ALLOW_DB names it (it rewrites queued runs and revokes computer keys there).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, appendFileSync, symlinkSync, writeFileSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BACKEND = resolve(__dirname, "..");
const PORT = Number(process.env.E2E_PORT ?? 4120);
const URL_ = `http://127.0.0.1:${PORT}`;
const SETTINGS = Number(process.env.E2E_SETTINGS ?? 16);
const BARS = Number(process.env.E2E_BARS ?? 1800);
const LANES = Number(process.env.E2E_LANES ?? 1);
const REPEAT = Math.max(1, Number(process.env.E2E_REPEAT ?? 2));
/** devices (default): hosted control only, helpers do everything. local: this server computes too — helper + server split. */
const MODE = process.env.E2E_MODE === "local" ? "local" : "devices";

const db = new URL(process.env.DATABASE_URL ?? "");
const dbName = db.pathname.replace(/^\//, "");
// Review M1: it rewrites queued runs and revokes computer keys, so only a database named as a test one, or named
// again in E2E_ALLOW_DB; and no ?host=/hostaddr= (pg would follow those over the URL's host).
if (db.hostname !== "127.0.0.1" || db.port !== "5433" || /preview/i.test(dbName) || db.searchParams.has("host")
  || db.searchParams.has("hostaddr") || !(/(test|e2e)/i.test(dbName) || process.env.E2E_ALLOW_DB === dbName)) {
  throw new Error("compute_helpers_e2e: DATABASE_URL must be a local TEST database on 127.0.0.1:5433 (name containing "
    + "test/e2e, or set E2E_ALLOW_DB=<that name>); never the preview DB");
}

const work = mkdtempSync(join(process.env.E2E_WORKDIR ?? tmpdir(), "ts-compute-e2e-"));
const results: Array<{ step: string; ok: boolean; detail: string }> = [];
const check = (step: string, ok: boolean, detail = ""): void => {
  results.push({ step, ok, detail });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${step}${detail ? ` — ${detail}` : ""}\n`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function http(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${URL_}${path}`, {
    method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}

/** A helper "install": its own directory with its own copy of the backend source (node_modules linked). */
function install(name: string, staleEngine: false | "native" | "pine" = false): string {
  const dir = join(work, name);
  mkdirSync(join(dir, "home"), { recursive: true });
  cpSync(join(BACKEND, "src"), join(dir, "src"), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) cpSync(join(BACKEND, f), join(dir, f));
  symlinkSync(join(BACKEND, "node_modules"), join(dir, "node_modules"));
  // An outdated install: one engine source file differs, so its engine fingerprint differs.
  if (staleEngine === "native") appendFileSync(join(dir, "src/engine/nativeRun.ts"), "\n// an older engine build\n");
  if (staleEngine === "pine") appendFileSync(join(dir, "src/pine/pineIdentity.ts"), "\n// an older Pine engine build\n");
  return dir;
}

interface Helper { name: string; dir: string; token: string; id: string; proc?: ChildProcess; exit?: Promise<number | null>; log: string }

async function enroll(name: string, staleEngine: false | "native" | "pine" = false): Promise<Helper> {
  const res = await http("POST", "/api/compute/devices", { name });
  if (res.status !== 201) throw new Error(`enrol ${name}: ${res.status} ${JSON.stringify(res.json)}`);
  const dir = install(name, staleEngine);
  writeFileSync(join(dir, "home/key"), res.json.token, { mode: 0o600 });
  chmodSync(join(dir, "home/key"), 0o600);
  return { name, dir, token: res.json.token, id: res.json.device.id, log: join(dir, "helper.log") };
}

function start(h: Helper): void {
  const out = openSync(h.log, "a");
  // A minimal environment: what an owner sets on another computer, nothing from this server.
  h.proc = spawn(process.execPath, ["--no-maglev", "--import", "tsx", "src/compute/deviceMain.ts"], {
    cwd: h.dir, stdio: ["ignore", out, out],
    env: { PATH: process.env.PATH ?? "", HOME: join(h.dir, "home"), TRADING_SCENE_URL: URL_,
      TRADING_SCENE_DEVICE_TOKEN_FILE: join(h.dir, "home/key"), COMPUTE_DEVICE_LANES: String(LANES), COMPUTE_DEVICE_RECIPES: "0" },
  });
  h.exit = new Promise((r) => h.proc!.on("exit", (code) => r(code)));
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 120_000, every = 250): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

async function main(): Promise<void> {
  process.stdout.write(`work dir ${work}\n`);
  const { migrate } = await import("../src/db/migrate");
  const { query, closePool } = await import("../src/db/pool");
  const symbols = await import("../src/repositories/symbols");
  const candles = await import("../src/repositories/candles");
  const seed = await import("../tests/support/computeSeed");
  await migrate();
  // The fixture series starts 2026-06-01 (+3000 h for this window), and a backtest may not end in the future.
  const END = Math.min(seed.SIM_START_MS + BARS * 3_600_000, Math.floor((Date.now() - 86_400_000) / 3_600_000) * 3_600_000);
  if (!(await symbols.getSymbol(seed.SIM_SYMBOL))) await symbols.addSymbol(seed.SIM_SYMBOL, "SIM", "USDT");
  await symbols.updateSymbolFilters(seed.SIM_SYMBOL, { priceTick: 0.01, qtyStep: 0, minNotional: 0 });
  await candles.upsertCandles(seed.simCandles(seed.SIM_STRATEGY, seed.SIM_PARAMS, END));
  await query("UPDATE backtests SET status = 'done' WHERE status IN ('queued', 'running')");
  await query("UPDATE ai_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND 'compute:device' = ANY(scopes)");

  // Review M2: nothing may already answer on the port (a leftover backend on another database would be used instead).
  if (await fetch(`${URL_}/api/compute/devices`).then(() => true, () => false)) {
    throw new Error(`compute_helpers_e2e: something already answers on ${URL_}; stop it or set E2E_PORT`);
  }
  const serverLog = join(work, "server.log");
  let serverExited = false;
  const spawnServer = (): ChildProcess => {
    serverExited = false;
    const p = spawn(process.execPath, ["--no-maglev", "--import", "tsx", "src/index.ts"], {
      cwd: BACKEND, stdio: ["ignore", openSync(serverLog, "a"), openSync(serverLog, "a")],
      env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", COMPUTE_EXECUTION: MODE, AUTH_ENABLED: "false" },
    });
    p.on("exit", () => { serverExited = true; });
    return p;
  };
  const serverUp = () => waitFor("the backend", async () => {
    if (serverExited) throw new Error(`the backend exited at start; see ${serverLog}`);
    return (await http("GET", "/api/compute/devices").catch(() => ({ status: 0 }))).status === 200;
  }, 90_000, 500);
  let server = spawnServer();
  const helpers: Helper[] = [];
  const cleanup = () => { for (const h of helpers) h.proc?.kill("SIGKILL"); server.kill("SIGTERM"); };
  process.on("exit", cleanup);
  // Review L3: a signal to this script stops what it started too.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(130));
  try {
    await serverUp();
    const list = await http("GET", "/api/compute/devices");
    check(`backend mode is COMPUTE_EXECUTION=${MODE}`, list.json.mode === MODE, `mode=${list.json.mode}`);

    const one = await enroll("helper-one");
    const two = await enroll("helper-two");
    helpers.push(one, two);
    // Scope: a computer key reaches only the compute routes.
    const notList = await http("GET", "/api/compute/devices", undefined, one.token);
    const notBacktests = await http("GET", "/api/backtests", undefined, one.token);
    check("a helper key cannot read the Computers list or backtests (narrow compute:device scope)",
      notList.status === 403 && notBacktests.status === 403, `devices ${notList.status}, backtests ${notBacktests.status}`);

    const body = seed.simBacktestBody({ endTime: new Date(END).toISOString() });
    const values = Array.from({ length: SETTINGS }, (_, i) => Math.round((0.6 + i * 0.05) * 1000) / 1000);
    const search = async (vals: number[] = values): Promise<string> => {
      const res = await http("POST", "/api/optimizer/runs", { strategyKey: body.strategyKey, symbol: body.symbol,
        timeframe: body.timeframe, startTime: body.startTime, endTime: body.endTime, baseParams: body.params,
        initialCapital: body.initialCapital, commissionPct: body.commissionPct, slippageTicks: body.slippageTicks,
        varied: [{ key: "touchAtrMult", values: vals }], budget: vals.length });
      if (res.status !== 201) throw new Error(`search: ${res.status} ${JSON.stringify(res.json).slice(0, 400)}`);
      return res.json.run.id as string;
    };
    const finished = (id: string) => waitFor(`search ${id}`, async () => {
      const v = await http("GET", `/api/optimizer/runs/${id}`);
      return v.json?.run?.status && v.json.run.status !== "running" ? v.json : null;
    }, 600_000, 200);
    /** Per setting: a hash of its metrics, equity curve and every trade. */
    const fingerprint = async (id: string) => {
      const { rows } = await query<{ v: string; status: string; device: string | null; h: string; trades: number; attempts: number }>(
        `SELECT b.params->>'touchAtrMult' AS v, b.status, b.compute_device_id::text AS device, b.compute_attempts AS attempts,
                md5(coalesce(b.metrics::text, '') || '|' || coalesce(b.equity_curve::text, '') || '|' || coalesce((
                  SELECT string_agg(row_to_json(t)::text, ',' ORDER BY t.trade_no) FROM (
                    SELECT trade_no, direction, entry_time, entry_price, exit_time, exit_price, qty, pnl, pnl_pct, exit_reason, run_up_pct, drawdown_pct, cum_profit FROM backtest_trades WHERE backtest_id = b.id
                    ORDER BY trade_no) t), '')) AS h,
                (SELECT count(*)::int FROM backtest_trades WHERE backtest_id = b.id) AS trades
           FROM backtests b WHERE b.optimization_run_id = $1 ORDER BY 1`, [id]);
      return rows;
    };
    const same = (a: Awaited<ReturnType<typeof fingerprint>>, b: typeof a) =>
      a.length === b.length && a.every((r, i) => r.v === b[i]?.v && r.h === b[i]?.h && r.status === b[i]?.status);

    // S — what a helper is sent: a key of its own claims one setting; its input holds only the run's own figures
    // and market data (no credential, key or other account's data), then it hands the run back.
    if (MODE === "devices") {
      const { decodeWire } = await import("../src/compute/wire");
      const probe = await http("POST", "/api/compute/devices", { name: "inspector" });
      const runId = await search([0.9, 0.95]);
      const { nativeEngineIdentity } = await import("../src/engine/nativeRun");
      const claimRes = await waitFor("a claim", async () => {
        const r = await http("POST", "/api/compute/claim", { engine: nativeEngineIdentity() }, probe.json.token);
        return r.json?.job ? r : null;
      }, 60_000, 500);
      const job = claimRes.json.job;
      const input = decodeWire(job.input) as Record<string, unknown>;
      const allowed = new Set(["strategyKey", "row", "feeds", "magnifierInterval", "startMs", "endMs", "tickSize", "qtyStep",
        "minNotional", "entryQtyStep", "halfSpread", "entryUnit", "minHoldoutBars", "engine", "searchSeed", "trialIndex"]);
      const extra = Object.keys(input).filter((k) => !allowed.has(k));
      const rowKeys = Object.keys(input.row as object).sort().join(",");
      const text = job.input as string;
      const leaks = [/tsk_[A-Za-z0-9_-]{20,}/, /secret/i, /password/i, /api[_-]?key/i, /DATABASE_URL|postgres:\/\//i]
        .filter((re) => re.test(text)).map(String);
      await http("POST", `/api/compute/jobs/${job.id}/release`, { attemptId: job.attemptId }, probe.json.token);
      await http("POST", `/api/optimizer/runs/${runId}/cancel`);
      await http("DELETE", `/api/compute/devices/${probe.json.device.id}`);
      check("S: a helper's job input is the run's own figures and market data only — no key, secret or database address",
        extra.length === 0 && leaks.length === 0, `top-level ${Object.keys(input).sort().join(",")}; row ${rowKeys}; `
        + `unexpected ${extra.join(",") || "none"}; matches ${leaks.join(",") || "none"}`);
    }

    const online = (h: Helper) => waitFor(`${h.name} online`, async () =>
      (await http("GET", "/api/compute/devices")).json.devices.find((d: any) => d.id === h.id)?.online);
    const timed = async () => { const t0 = Date.now(); const id = await search(); const view = await finished(id); return { id, view, ms: Date.now() - t0 }; };

    if (MODE === "local") {
      // The server alone (its own queue worker), then the server + one helper, then + two: identical, and split.
      const timedLocal = async () => { const t0 = Date.now(); const id = await search(); await finished(id); return { id, ms: Date.now() - t0 }; };
      const warm = await timedLocal();
      const fs0 = await fingerprint(warm.id);
      const solo = await timedLocal();
      const fs = await fingerprint(solo.id);
      check("L: this server alone ran the search (no helper online)", fs.every((r) => r.status === "done" && r.device === null) && same(fs0, fs),
        `${solo.ms} ms`);
      start(one);
      await waitFor("helper-one online", async () => (await http("GET", "/api/compute/devices")).json.devices.find((d: any) => d.id === one.id)?.online);
      const withOne = await timedLocal();
      const f1 = await fingerprint(withOne.id);
      const s1 = { server: f1.filter((r) => r.device === null).length, helper: f1.filter((r) => r.device === one.id).length };
      check("L: server + one helper — split between them, every setting identical to the server-only run", same(fs, f1)
        && s1.server > 0 && s1.helper > 0 && s1.server + s1.helper === SETTINGS,
        `server ${s1.server}, helper ${s1.helper}; ${withOne.ms} ms vs server alone ${solo.ms} ms`);
      start(two);
      await waitFor("helper-two online", async () => (await http("GET", "/api/compute/devices")).json.devices.find((d: any) => d.id === two.id)?.online);
      const withTwo = await timedLocal();
      const f2 = await fingerprint(withTwo.id);
      check("L: server + two helpers — every setting identical", same(fs, f2),
        `server ${f2.filter((r) => r.device === null).length}, helper-one ${f2.filter((r) => r.device === one.id).length}, `
        + `helper-two ${f2.filter((r) => r.device === two.id).length}; ${withTwo.ms} ms`);
      process.stdout.write(`${JSON.stringify({ mode: MODE, settings: SETTINGS, serverAloneMs: solo.ms, serverPlusOneMs: withOne.ms,
        serverPlusTwoMs: withTwo.ms, loadavg: (await import("node:os")).loadavg().map((x) => Math.round(x * 10) / 10) })}\n`);
      cleanup();
      await closePool();
      summarize();
    }

    // Warm-up + reference: one helper (its first search also warms this server's caches; not timed).
    start(one);
    await online(one);
    const ref = await timed();
    const fa = await fingerprint(ref.id);
    check(`A: one helper ran the ${SETTINGS}-setting search`, ref.view.run.status === "done" && fa.every((r) => r.status === "done"),
      `trades/setting ${fa.map((r) => r.trades).join(",")}`);

    // A/B alternately, REPEAT times: one helper, then two. Every run must equal the reference exactly.
    const tAs: number[] = []; const tBs: number[] = [];
    let allSame = true; let onceEach = true; let split = { one: 0, two: 0 }; let graceful = true;
    for (let r = 0; r < REPEAT; r++) {
      const a = await timed();
      tAs.push(a.ms);
      allSame &&= same(fa, await fingerprint(a.id));
      start(two);
      await online(two);
      const b = await timed();
      tBs.push(b.ms);
      const fb = await fingerprint(b.id);
      allSame &&= same(fa, fb);
      onceEach &&= fb.every((x) => x.attempts === 1);
      split = { one: fb.filter((x) => x.device === one.id).length, two: fb.filter((x) => x.device === two.id).length };
      if (r < REPEAT - 1) { two.proc!.kill("SIGTERM"); graceful &&= (await two.exit) === 0; }
    }
    const median = (v: number[]) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)]!;
    const tA = median(tAs); const tB = median(tBs);
    check("B: one- and two-helper runs — every setting identical to the reference (metrics, equity curve, every trade)", allSame,
      `one helper ${tAs.join("/")} ms, two helpers ${tBs.join("/")} ms; median x${(tA / tB).toFixed(2)}`);
    check("B: the work was split across both helpers, each setting claimed exactly once", split.one > 0 && split.two > 0
      && split.one + split.two === SETTINGS && onceEach, `helper-one ${split.one}, helper-two ${split.two}`);
    if (REPEAT > 1) check("B: an idle helper stopped with SIGTERM exits 0", graceful);

    // C — SIGKILL one helper mid-search, then restart it.
    const c = await search();
    await waitFor("C under way", async () => (await fingerprint(c)).some((r) => r.status === "done"), 120_000, 50);
    two.proc!.kill("SIGKILL");
    await two.exit;
    await sleep(2_000);
    start(two);
    await finished(c);
    const fc = await fingerprint(c);
    check("C: helper killed and restarted mid-search — every setting still identical", same(fa, fc),
      `settings taken again after the kill: ${fc.filter((r) => r.attempts > 1).length}`);

    // G — graceful stop mid-run: SIGTERM a busy helper; it finishes or hands back, exits 0; results identical.
    const g = await search();
    await waitFor("G under way", async () => (await fingerprint(g)).some((r) => r.status === "running" && r.device === two.id), 120_000, 20);
    const logFrom = readFileSync(two.log, "utf8").length;
    two.proc!.kill("SIGTERM");
    const gCode = await two.exit;
    await finished(g);
    const fg = await fingerprint(g);
    const gLog = readFileSync(two.log, "utf8").slice(logFrom);
    check("G: SIGTERM while busy — exits 0, its run finished or handed back, results identical", gCode === 0 && same(fa, fg)
      && /"computer stopping"/.test(gLog), `exit ${String(gCode)}; ${/run handed back/.test(gLog) ? "its run was handed back" : /result answered/.test(gLog) ? "its run finished within the grace time" : "it held no run"}`);
    start(two);
    await online(two);

    // H (R26) — the Platform goes away while helpers hold runs (crash + restart of the server, i.e. the
    // helper's network connection is gone mid-job): helpers keep computing, wait, resend; nothing lost or doubled.
    const hFrom = new Map([one, two].map((x) => [x.name, readFileSync(x.log, "utf8").length]));
    const since = (x: Helper) => readFileSync(x.log, "utf8").slice(hFrom.get(x.name) ?? 0);
    const h = await search();
    // Kill the server the moment a helper has a job in hand (a run takes ~0.3 s here), so its result has nowhere to go.
    await waitFor("H: a helper holding a job", async () => [one, two].some((x) => /"job claimed"/.test(since(x))), 120_000, 5);
    server.kill("SIGKILL");
    await waitFor("the backend to stop", async () => serverExited, 15_000, 50);
    const downAt = Date.now();
    await sleep(8_000);
    server = spawnServer();
    await serverUp();
    const downMs = Date.now() - downAt;
    await finished(h);
    const fh = await fingerprint(h);
    const hLogs = [one, two].map(since).join("\n");
    const hAlive = [one, two].every((x) => x.proc!.exitCode === null);
    const resent = (hLogs.match(/result upload waiting/g) ?? []).length;
    check("H: Platform down while a helper holds a job (server killed, restarted) — the helper keeps its result, resends it, "
      + "every setting identical, none lost or doubled",
      same(fa, fh) && hAlive && resent > 0 && fh.every((r) => r.status === "done"),
      `down ${downMs} ms; ${resent} upload retries; settings taken again (a claim answered into the outage waits out its 60 s lease): `
      + `${fh.filter((r) => r.attempts > 1).length}; helpers still running ${String(hAlive)}`);

    // D — cancel mid-search.
    const d = await search();
    await waitFor("D under way", async () => (await fingerprint(d)).some((r) => r.status === "done"), 120_000, 50);
    const cancel = await http("POST", `/api/optimizer/runs/${d}/cancel`);
    const dView = await finished(d);
    await sleep(6_000);
    const { rows: left } = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM backtests WHERE optimization_run_id = $1 AND status IN ('queued', 'running')", [d]);
    check("D: cancel mid-search — search cancelled, nothing left queued/running", cancel.status < 300 && dView.run.status === "cancelled"
      && left[0]?.n === 0, `cancel ${cancel.status}, run ${dView.run.status}, left ${left[0]?.n}, done ${dView.progress?.done}/${dView.progress?.total}`);

    // E — a helper on a different engine is refused and exits 2.
    const stale = await enroll("helper-old-engine", "native");
    helpers.push(stale);
    start(stale);
    const staleCode = await Promise.race([stale.exit!, sleep(90_000).then(() => "timeout" as const)]);
    const listed = await http("GET", "/api/compute/devices");
    const staleRow = listed.json.devices.find((x: any) => x.id === stale.id);
    const startedEngine = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .find((e) => e.event === "computer started")?.engine as string | undefined;
    check("E: the Computers list's engine equals a current helper's start-up engine, and differs from the old one's",
      typeof listed.json.engine === "string" && startedEngine(one.log) === listed.json.engine && startedEngine(stale.log) !== listed.json.engine,
      `site ${listed.json.engine}; current ${startedEngine(one.log)}; old ${startedEngine(stale.log)}`);
    check("E: a helper on another engine version is refused (exit 2) and listed as engine mismatch",
      staleCode === 2 && staleRow?.engineMatch === false && /different version/.test(readFileSync(stale.log, "utf8")),
      `exit ${String(staleCode)}, engineMatch ${String(staleRow?.engineMatch)}`);

    // E2 — same native engine, older Pine engine: it keeps running (native runs only) and says so once.
    const oldPine = await enroll("helper-old-pine", "pine");
    helpers.push(oldPine);
    start(oldPine);
    await online(oldPine);
    await waitFor("the Pine notice", async () => /Pine engine differs/.test(readFileSync(oldPine.log, "utf8")), 30_000, 250);
    const pineRow = (await http("GET", "/api/compute/devices")).json.devices.find((x: any) => x.id === oldPine.id);
    oldPine.proc!.kill("SIGTERM");
    const pineCode = await oldPine.exit;
    check("E2: a helper on an older Pine engine only: stays connected for native runs, logs that it takes native runs only",
      pineRow?.engineMatch === true && pineRow?.pineMatch === false && pineCode === 0
      && (readFileSync(oldPine.log, "utf8").match(/Pine engine differs/g) ?? []).length === 1, `engineMatch ${String(pineRow?.engineMatch)}, pineMatch ${String(pineRow?.pineMatch)}, exit ${String(pineCode)}`);

    // F — disconnect (revoke) a running helper.
    const del = await http("DELETE", `/api/compute/devices/${one.id}`);
    const oneCode = await Promise.race([one.exit!, sleep(30_000).then(() => "timeout" as const)]);
    const oneRow = (await http("GET", "/api/compute/devices")).json.devices.find((x: any) => x.id === one.id);
    check("F: disconnecting a helper stops it (exit 2); listed disconnected", del.status === 200 && oneCode === 2
      && (oneRow === undefined || oneRow.status === "disconnected"), `delete ${del.status}, exit ${String(oneCode)}, status ${oneRow?.status ?? "(not listed)"}`);

    // E2E_HOLD_MS (evidence only): keep the backend up with one helper busy, one never connected, so the
    // Research → Computers page can be looked at (e.g. a dev frontend with BACKEND_URL=http://127.0.0.1:$E2E_PORT).
    const hold = Number(process.env.E2E_HOLD_MS ?? 0);
    if (hold > 0) {
      await enroll("never-started");
      const twenty = Array.from({ length: 20 }, (_, i) => Math.round((0.5 + i * 0.03) * 1000) / 1000);
      let long = await search(twenty);
      process.stdout.write(`holding ${hold} ms (searches keep helper-two busy)\n`);
      const until = Date.now() + hold;
      while (Date.now() < until) {
        await sleep(2_000);
        const v = await http("GET", `/api/optimizer/runs/${long}`);
        if (v.json?.run?.status !== "running") long = await search(twenty);
      }
      await http("POST", `/api/optimizer/runs/${long}/cancel`);
    }

    process.stdout.write(`${JSON.stringify({ settings: SETTINGS, bars: BARS, lanesPerHelper: LANES, repeat: REPEAT, singleMs: tAs, twoHelpersMs: tBs,
      loadavg: (await import("node:os")).loadavg().map((x) => Math.round(x * 10) / 10), cpus: (await import("node:os")).cpus().length,
      medianSpeedup: Number((tA / tB).toFixed(2)), split })}\n`);
  } finally {
    cleanup();
    await closePool();
  }
  summarize();
}

function summarize(): never {
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} passed. Logs: ${work}\n`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`${(e as Error).stack ?? e}\n`); process.exit(1); });
