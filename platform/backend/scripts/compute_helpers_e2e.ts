/**
 * R25 — Compute Helper lifecycle, end to end, with REAL separate processes.
 *
 *   cd platform/backend
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5433/r25_compute \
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
 *      F: disconnect (revoke) a running helper — it exits with code 2; the
 *         list shows it disconnected.
 *
 * Same Mac ≠ separate machines: this proves the protocol, isolation and
 * correctness over real HTTP between real processes, not network/OS
 * differences between physical computers (docs/COMPUTE_HELPER.md, owner test).
 *
 * Refuses any database that is not on 127.0.0.1:5433, and the preview DB.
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

const db = new URL(process.env.DATABASE_URL ?? "");
if (db.hostname !== "127.0.0.1" || db.port !== "5433" || /preview/i.test(db.pathname)) {
  throw new Error("compute_helpers_e2e: DATABASE_URL must be a local test database on 127.0.0.1:5433 (never the preview DB)");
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
function install(name: string, staleEngine = false): string {
  const dir = join(work, name);
  mkdirSync(join(dir, "home"), { recursive: true });
  cpSync(join(BACKEND, "src"), join(dir, "src"), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) cpSync(join(BACKEND, f), join(dir, f));
  symlinkSync(join(BACKEND, "node_modules"), join(dir, "node_modules"));
  // An outdated install: one engine source file differs, so its engine fingerprint differs.
  if (staleEngine) appendFileSync(join(dir, "src/engine/nativeRun.ts"), "\n// an older engine build\n");
  return dir;
}

interface Helper { name: string; dir: string; token: string; id: string; proc?: ChildProcess; exit?: Promise<number | null>; log: string }

async function enroll(name: string, staleEngine = false): Promise<Helper> {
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

  const serverLog = join(work, "server.log");
  const server = spawn(process.execPath, ["--no-maglev", "--import", "tsx", "src/index.ts"], {
    cwd: BACKEND, stdio: ["ignore", openSync(serverLog, "a"), openSync(serverLog, "a")],
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", COMPUTE_EXECUTION: "devices", AUTH_ENABLED: "false" },
  });
  const helpers: Helper[] = [];
  const cleanup = () => { for (const h of helpers) h.proc?.kill("SIGKILL"); server.kill("SIGTERM"); };
  process.on("exit", cleanup);
  try {
    await waitFor("the backend", async () => (await http("GET", "/api/compute/devices").catch(() => ({ status: 0 }))).status === 200, 90_000, 500);
    const list = await http("GET", "/api/compute/devices");
    check("backend is hosted control only (COMPUTE_EXECUTION=devices)", list.json.mode === "devices", `mode=${list.json.mode}`);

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
    const search = async (): Promise<string> => {
      const res = await http("POST", "/api/optimizer/runs", { strategyKey: body.strategyKey, symbol: body.symbol,
        timeframe: body.timeframe, startTime: body.startTime, endTime: body.endTime, baseParams: body.params,
        initialCapital: body.initialCapital, commissionPct: body.commissionPct, slippageTicks: body.slippageTicks,
        varied: [{ key: "touchAtrMult", values }], budget: SETTINGS });
      if (res.status !== 201) throw new Error(`search: ${res.status} ${JSON.stringify(res.json).slice(0, 400)}`);
      return res.json.run.id as string;
    };
    const finished = (id: string) => waitFor(`search ${id}`, async () => {
      const v = await http("GET", `/api/optimizer/runs/${id}`);
      return v.json?.run?.status && v.json.run.status !== "running" ? v.json : null;
    }, 600_000, 200);
    /** Per setting: a hash of its metrics, equity curve and every trade. */
    const fingerprint = async (id: string) => {
      const { rows } = await query<{ v: string; status: string; device: string | null; h: string; trades: number }>(
        `SELECT b.params->>'touchAtrMult' AS v, b.status, b.compute_device_id::text AS device,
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

    // A — the single-worker baseline.
    start(one);
    await waitFor("helper-one online", async () => (await http("GET", "/api/compute/devices")).json.devices.find((d: any) => d.id === one.id)?.online);
    let t0 = Date.now();
    const a = await search();
    const aView = await finished(a);
    const tA = Date.now() - t0;
    const fa = await fingerprint(a);
    check(`A: one helper ran the ${SETTINGS}-setting search`, aView.run.status === "done" && fa.every((r) => r.status === "done"),
      `${tA} ms; trades/setting ${fa.map((r) => r.trades).join(",")}`);

    // B — two helpers, same search.
    start(two);
    await waitFor("helper-two online", async () => (await http("GET", "/api/compute/devices")).json.devices.find((d: any) => d.id === two.id)?.online);
    t0 = Date.now();
    const b = await search();
    await finished(b);
    const tB = Date.now() - t0;
    const fb = await fingerprint(b);
    const split = { one: fb.filter((r) => r.device === one.id).length, two: fb.filter((r) => r.device === two.id).length };
    check("B: two helpers — every setting identical to the single-helper run", same(fa, fb), `${tB} ms vs ${tA} ms (x${(tA / tB).toFixed(2)})`);
    check("B: the work was split across both helpers, each setting once", split.one > 0 && split.two > 0 && split.one + split.two === SETTINGS,
      `helper-one ${split.one}, helper-two ${split.two}`);

    // C — SIGKILL one helper mid-search, then restart it.
    const c = await search();
    await waitFor("C under way", async () => (await fingerprint(c)).some((r) => r.status === "done"), 120_000, 50);
    two.proc!.kill("SIGKILL");
    await two.exit;
    await sleep(2_000);
    start(two);
    await finished(c);
    const fc = await fingerprint(c);
    check("C: helper killed and restarted mid-search — every setting still identical", same(fa, fc));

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
    const stale = await enroll("helper-old-engine", true);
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

    // F — disconnect (revoke) a running helper.
    const del = await http("DELETE", `/api/compute/devices/${one.id}`);
    const oneCode = await Promise.race([one.exit!, sleep(30_000).then(() => "timeout" as const)]);
    const oneRow = (await http("GET", "/api/compute/devices")).json.devices.find((x: any) => x.id === one.id);
    check("F: disconnecting a helper stops it (exit 2); listed disconnected", del.status === 200 && oneCode === 2
      && (oneRow === undefined || oneRow.status === "disconnected"), `delete ${del.status}, exit ${String(oneCode)}, status ${oneRow?.status ?? "(not listed)"}`);

    process.stdout.write(`${JSON.stringify({ settings: SETTINGS, bars: BARS, lanesPerHelper: LANES, singleMs: tA, twoHelpersMs: tB,
      speedup: Number((tA / tB).toFixed(2)), split })}\n`);
  } finally {
    cleanup();
    await closePool();
  }
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} passed. Logs: ${work}\n`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { process.stderr.write(`${(e as Error).stack ?? e}\n`); process.exit(1); });
