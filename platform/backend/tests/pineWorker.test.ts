/**
 * BE-23 — a user-supplied Pine script must not be able to stall the API.
 *
 * The audit's finding was that `/api/pine/run` executed the interpreter on the
 * process's own event loop with a 45-second budget, so one heavy script blocked
 * live alert evaluation and webhook dispatch for as long as it ran. These tests
 * pin the property that fixes it: the run happens elsewhere, this thread stays
 * responsive throughout, and the run is bounded in time and in concurrency.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import Fastify from "fastify";
import { pineRoutes } from "../src/api/routes/pine";
import type { Bars } from "../src/engine/mtf";
import { PineInterpreter } from "../src/pine/interpreter";
import {
  PineBusyError, compilePineInWorker, compilePoolState, pineWorkerEntry, poolState, runPineInWorker,
} from "../src/pine/runInWorker";

function makeBars(n: number): Bars {
  const time: number[] = [], open: number[] = [], high: number[] = [],
    low: number[] = [], close: number[] = [], volume: number[] = [], closeTime: number[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    px *= 1 + Math.sin(i / 7) * 0.01;
    time.push(1_700_000_000_000 + i * 900_000);
    closeTime.push(1_700_000_000_000 + (i + 1) * 900_000 - 1);
    open.push(o); close.push(px);
    high.push(Math.max(o, px) * 1.002);
    low.push(Math.min(o, px) * 0.998);
    volume.push(1000 + i);
  }
  return { symbol: "TESTUSDT", interval: "15m", time, open, high, low, close, volume, closeTime, length: n };
}

const BARS = makeBars(300);

/*
 * R25: a thread announces `{ kind: "loaded" }` once its modules are loaded and is
 * terminated only from then on (Node 26 can abort the whole process when a thread
 * is terminated mid-load: scripts/repro_worker_abort.ts). An aborted caller is
 * still answered at once, but the thread's pool place is kept until the thread has
 * really gone — so "the pool drained" is now awaited, never assumed instantly.
 */
async function drained(state: () => { running: number; queued: number }, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while ((state().running > 0 || state().queued > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([state().running, state().queued], [0, 0], "every thread left the pool");
}
/** The first message that is not the load announcement. */
const answer = (worker: Worker) => new Promise<{ kind: string; message?: string }>((resolve, reject) => {
  worker.on("message", (msg: { kind: string }) => { if (msg.kind !== "loaded") resolve(msg); });
  worker.once("error", reject);
});

const request = (source: string, timeBudgetMs = 10_000) => ({
  source, bars: BARS, startIdx: 0, endIdx: BARS.length - 1,
  broker: null, timeBudgetMs,
});

test("an indicator runs on the worker and returns its plots", async () => {
  const out = await runPineInWorker(request(`
//@version=5
indicator("worker smoke")
plot(ta.sma(close, 10), title="sma")
`));
  assert.equal(out.kind, "ok");
  const run = (out as { kind: "ok"; run: Record<string, unknown> }).run;
  const plots = run.plots as { title: string; data: (number | null)[] }[];
  assert.equal(plots.length, 1);
  assert.equal(plots[0]!.title, "sma");
  assert.equal(plots[0]!.data.length, BARS.length);
});

test("a strategy run comes back with trades, metrics and an equity curve", async () => {
  const out = await runPineInWorker({
    ...request(`
//@version=5
strategy("worker strategy")
if ta.crossover(ta.sma(close, 5), ta.sma(close, 20))
    strategy.entry("L", strategy.long)
if ta.crossunder(ta.sma(close, 5), ta.sma(close, 20))
    strategy.close("L")
`),
    broker: {
      initialCapital: 1000, commissionPct: 0.1, slippageTicks: 0,
      tickSize: 0.01, qtyCash: 930, qtyPctEquity: 0,
    },
  });
  assert.equal(out.kind, "ok");
  const run = (out as { kind: "ok"; run: Record<string, unknown> }).run;
  assert.ok(Array.isArray(run.trades));
  assert.ok(run.metrics && typeof run.metrics === "object");
  assert.ok(Array.isArray(run.equityCurve));
});

test("interactive strategy workers quarantine partial engines while indicators remain available", async () => {
  for (const selector of ["legacy-baseline", "feeInclusiveAffordability"]) {
    for (const strategy of [true, false]) {
      const worker = new Worker(pineWorkerEntry(), {
        env: { ...process.env, ENGINE_CORRECTIONS: selector },
        workerData: {
          ...request(strategy ? 'strategy("quarantine")' : 'indicator("available")\nplot(close)'),
          broker: strategy ? {
            initialCapital: 100, commissionPct: 5, slippageTicks: 0,
            tickSize: 1, qtyCash: 100, qtyPctEquity: 0,
          } : null,
        },
      });
      const out = await answer(worker);
      assert.equal(out.kind, strategy ? "crash" : "ok", selector);
      if (strategy) assert.match(out.message ?? "", /quarantined/);
      await worker.terminate();
    }
  }
});

test("a syntax error is a script error, not a dead thread", async () => {
  const out = await runPineInWorker(request(`
//@version=5
indicator("broken"
plot(close)
`));
  assert.equal(out.kind, "script-error");
  const errs = (out as { errors: { message: string }[] }).errors;
  assert.ok(errs.length > 0);
  assert.ok(errs[0]!.message.length > 0);
});

test("THE POINT OF BE-23: this thread keeps running while a script does", async () => {
  // A script that burns its whole budget in a tight loop. Before this change it
  // would have held the only event loop for the entire run.
  const heavy = runPineInWorker(request(`
//@version=5
indicator("hot loop")
var float acc = 0.0
for i = 0 to 200000
    acc := acc + math.sin(i)
plot(acc)
`, 4_000));

  // Sample a timer on THIS loop while the script runs. If the interpreter were
  // still inline, every one of these would arrive in a single late burst.
  const gaps: number[] = [];
  let last = Date.now();
  const ticker = setInterval(() => {
    const now = Date.now();
    gaps.push(now - last);
    last = now;
  }, 20);
  const out = await heavy;
  clearInterval(ticker);

  assert.ok(gaps.length >= 5, `expected the local loop to keep ticking, got ${gaps.length} ticks`);
  const worst = Math.max(...gaps);
  assert.ok(worst < 1_000, `event loop stalled for ${worst}ms while a Pine script ran`);
  assert.ok(["ok", "script-error", "timeout"].includes(out.kind), out.kind);
});

test("a runaway script is stopped, and says so", async () => {
  const started = Date.now();
  const out = await runPineInWorker(request(`
//@version=5
indicator("runaway")
var float acc = 0.0
for i = 0 to 100000000
    acc := acc + i
plot(acc)
`, 1_500));
  const elapsed = Date.now() - started;
  // Either the interpreter's own deadline fired (script-error) or the parent
  // terminated the thread (timeout). Both are bounded; neither is "ok".
  assert.ok(out.kind === "script-error" || out.kind === "timeout", out.kind);
  assert.ok(elapsed < 15_000, `a runaway script ran for ${elapsed}ms`);
});

test("concurrency is bounded and the queue refuses rather than growing", async () => {
  const before = poolState();
  assert.ok(before.max >= 1);
  const source = `
//@version=5
indicator("queue filler")
var float acc = 0.0
for i = 0 to 400000
    acc := acc + math.sin(i)
plot(acc)
`;
  // One more than the pool and the queue can hold together.
  const overflow = before.max + 8 + 1;
  const runs = Array.from({ length: overflow }, () => runPineInWorker(request(source, 4_000)));
  const settled = await Promise.allSettled(runs);
  const refused = settled.filter(
    (r) => r.status === "rejected" && r.reason instanceof PineBusyError
  );
  assert.equal(refused.length, 1, "the run past the queue limit must be refused, not queued");
  // Everything else completed one way or another, and the pool drained.
  await drained(poolState);
});

/*
 * W2D-01: a run whose caller has gone gives its place up.
 *
 * Every chart interval/symbol switch starts a fresh run of every applied study
 * and the browser now cancels the one it superseded. Without this, the
 * cancelled run still waited for — and then held — one of the pool's workers,
 * so a few quick switches queued tens of seconds of unwanted work ahead of the
 * run the chart was waiting for, which the Next proxy then cut off with a 500.
 */
const SLOW_SOURCE = `
//@version=5
indicator("slow")
var float acc = 0.0
// Inside every guard (100k per loop, 20M per run), so it is slow rather than
// refused: 300 bars x 60k iterations.
for i = 0 to 60000
    acc := acc + math.sin(i)
plot(acc)
`;

test("W2D-01: a QUEUED run whose caller aborts leaves the queue and never takes a worker", async () => {
  const { max } = poolState();
  const holders = Array.from({ length: max }, () => new AbortController());
  const busy = holders.map((c) => runPineInWorker(request(SLOW_SOURCE, 20_000), c.signal));
  const queuedCaller = new AbortController();
  const queued = runPineInWorker(request(SLOW_SOURCE, 20_000), queuedCaller.signal);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(poolState().running, max);
  assert.equal(poolState().queued, 1);

  const started = Date.now();
  queuedCaller.abort();
  const out = await queued;
  assert.equal(out.kind, "aborted");
  assert.ok(Date.now() - started < 1_000, "a cancelled waiter must not wait for a worker");
  assert.equal(poolState().queued, 0, "the cancelled run is still holding a place in the queue");
  assert.equal(poolState().running, max, "and it must never have taken a slot");

  // The runs that ARE running are cancelled too, and their threads stop.
  const stopping = Date.now();
  for (const c of holders) c.abort();
  const outs = await Promise.all(busy);
  assert.deepEqual(outs.map((o) => o.kind), holders.map(() => "aborted"));
  assert.ok(Date.now() - stopping < 2_000, "a cancelled RUNNING run must free its worker at once");
  await drained(poolState);
});

test("W2D-01: a cancelled run hands its worker straight to the next waiter", async () => {
  const { max } = poolState();
  const holders = Array.from({ length: max }, () => new AbortController());
  const busy = holders.map((c) => runPineInWorker(request(SLOW_SOURCE, 20_000), c.signal));
  // The run the chart is actually waiting for, behind a full pool.
  const wanted = runPineInWorker(request(`
//@version=5
indicator("wanted")
plot(close)
`, 10_000));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(poolState().queued, 1);
  const started = Date.now();
  holders[0]!.abort();
  const out = await wanted;
  assert.equal(out.kind, "ok");
  assert.ok(Date.now() - started < 10_000,
    "the wanted run waited for a superseded run to finish instead of taking its worker");
  for (const c of holders) c.abort();
  await Promise.all(busy);
  await drained(poolState);
});

test("W2D-01: an already-aborted signal never starts a run", async () => {
  const caller = new AbortController();
  caller.abort();
  const out = await runPineInWorker(request("//@version=5\nindicator(\"x\")\nplot(close)"), caller.signal);
  assert.equal(out.kind, "aborted");
  await drained(poolState);
});

test("the worker entry starts without inheriting this thread's TypeScript loader", async () => {
  // A worker thread does not reliably inherit the parent's loader: on Node 22
  // the hooks tsx registers through `module.register()` do not apply inside
  // one, so a `.ts` entry was read by Node's own type stripping and died on
  // its first relative import — every run above came back "crash" there while
  // passing on Node 26. Starting a real worker with an EMPTY `execArgv` is the
  // strongest form of that condition: no loader is inherited at all, so the
  // entry has to bring its own. This pins the entry, not the interpreter.
  const outcome = await new Promise<{ kind: string; message?: string }>((resolve) => {
    const worker = new Worker(pineWorkerEntry(), {
      workerData: { ...request("//@version=5\nindicator(\"entry\")\nplot(close)", 5_000) },
      execArgv: [],
    });
    worker.on("message", (msg: { kind: string }) => { if (msg.kind !== "loaded") resolve(msg); });
    worker.on("error", (err) => resolve({ kind: "crash", message: err.message }));
    worker.on("exit", () => resolve({ kind: "crash", message: "exited without answering" }));
  });
  assert.equal(outcome.kind, "ok", outcome.message ?? "");
});

// ── MCP review F1: compile is untrusted work too ─────────────────────────────

/** The reviewer's shape: a loop of concats that used to skip the element cap. */
const CONCAT_ATTACK = `//@version=5
indicator("x")
big = array.new_float(0)
for i = 0 to 100000
    array.concat(big, array.new_float(100000, 1.0))
plot(close)`;

test("MCP F1: every array/matrix growth path is capped, so the concat loop ends with a clear error", () => {
  const started = Date.now();
  const attack = PineInterpreter.compile(CONCAT_ATTACK);
  assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started}ms`);
  assert.match(attack.errors[0]?.message ?? "", /array\.concat: .*1,000,000 element limit/);
  for (const [grow, fn] of [
    ["array.unshift(a, 1.0)", "array.unshift"],
    ["array.insert(a, 0, 1.0)", "array.insert"],
    ["array.push(a, 1.0)", "array.push"],
    ["array.concat(a, array.new_float(1))", "array.concat"],
  ] as const) {
    const { errors } = PineInterpreter.compile(`//@version=5\nindicator("x")\na = array.new_float(1000000)\n${grow}\nplot(close)`);
    assert.match(errors[0]?.message ?? "", new RegExp(`${fn.replace(".", "\\.")}: .*element limit`), grow);
  }
  for (const grow of ["matrix.add_row(m)", "matrix.add_col(m)"]) {
    const { errors } = PineInterpreter.compile(`//@version=5\nindicator("x")\nm = matrix.new<float>(1000, 1000)\n${grow}\nplot(close)`);
    assert.match(errors[0]?.message ?? "", /element limit/, grow);
  }
});

test("MCP F1: POST /api/pine/compile runs off this thread, bounded, and refuses oversized source", async () => {
  const app = Fastify({ logger: false });
  await pineRoutes(app);
  try {
    const heapBefore = process.memoryUsage().heapUsed;
    const gaps: number[] = [];
    let last = Date.now();
    const ticker = setInterval(() => { const now = Date.now(); gaps.push(now - last); last = now; }, 20);
    const started = Date.now();
    const res = await app.inject({ method: "POST", url: "/api/pine/compile", payload: { source: CONCAT_ATTACK } });
    clearInterval(ticker);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { ok: boolean; errors: { message: string }[] };
    assert.equal(body.ok, false);
    assert.match(body.errors[0]!.message, /element limit/);
    assert.ok(Date.now() - started < 10_000, `compile took ${Date.now() - started}ms`);
    assert.ok(Math.max(0, ...gaps) < 1_000, `event loop stalled for ${Math.max(...gaps)}ms`);
    assert.ok(process.memoryUsage().heapUsed - heapBefore < 100 * 1024 * 1024, "the API heap did not take the allocation");

    const huge = await app.inject({ method: "POST", url: "/api/pine/compile",
      payload: { source: `//@version=5\nindicator("x")\n${"//".padEnd(200_001, "x")}` } });
    assert.equal(huge.statusCode, 400);
    assert.match((huge.json() as { error: string }).error, /too large/);

    const fine = await app.inject({ method: "POST", url: "/api/pine/compile",
      payload: { source: `//@version=5\nindicator("Fine", overlay=true)\nlen = input.int(14, "Length")\nplot(ta.sma(close, len))` } });
    const ok = fine.json() as { ok: boolean; meta: { title: string; overlay: boolean; inputs: unknown[] } };
    assert.deepEqual([ok.ok, ok.meta.title, ok.meta.overlay, ok.meta.inputs.length], [true, "Fine", true, 1]);
  } finally {
    await app.close();
  }
  await drained(poolState);
});

test("MCP F1: a compile that exhausts its worker's heap costs only that thread", async () => {
  // Each line is under the per-array cap; together they outgrow the worker's
  // heap ceiling. Before, this ran on the API thread and took the process down.
  const lines = Array.from({ length: 160 }, (_, i) => `a${i} = array.new_float(1000000, ${i}.5)`).join("\n");
  const started = Date.now();
  const out = (await compilePineInWorker(`//@version=5\nindicator("x")\n${lines}\nplot(close)`))!;
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started}ms`);
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0]!.message, /the script exhausted its memory limit/);
  await drained(poolState);
});

// ── MCP review R1: checks have their own lane ────────────────────────────────

// Busy for seconds within the interpreter's limits: each loop stays under the
// 100,000-iteration guard, and the run ends at the 20M total-iteration cap
// (a single 0..100,000,000 loop tripped the per-loop guard on bar 0 in ~0.2s,
// so the pool emptied before the compile finished and the test raced).
const SPIN = `//@version=5
indicator("spin")
x = 0.0
for i = 0 to 99999
    x := x + math.sqrt(i) * math.log(i + 1)
plot(x)`;

test("MCP R1: a compile is not queued behind long runs that fill the run pool", async () => {
  const caller = new AbortController();
  const max = poolState().max;
  const runs = Array.from({ length: max + 1 }, () => runPineInWorker(request(SPIN, 20_000), caller.signal));
  try {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(poolState().running, max, "every run worker is busy");
    assert.equal(poolState().queued, 1);
    const started = Date.now();
    const out = await compilePineInWorker(`//@version=5\nindicator("quick")\nplot(close)`);
    assert.ok(Date.now() - started < 3_000, `compile waited ${Date.now() - started}ms behind runs`);
    assert.deepEqual([out?.errors.length, out?.meta.title], [0, "quick"]);
    assert.equal(poolState().running, max, "the runs were still holding every run worker throughout");
  } finally {
    caller.abort();
    await Promise.all(runs);
  }
  await drained(poolState);
  await drained(compilePoolState);
});

test("MCP R1: one account holds at most two checks; a cancelled check leaves the lane", async () => {
  const app = Fastify({ logger: false });
  await pineRoutes(app);
  try {
    const payload = { source: `//@version=5\nindicator("x")\nplot(close)` };
    const three = await Promise.all([0, 1, 2].map(() => app.inject({ method: "POST", url: "/api/pine/compile", payload })));
    assert.deepEqual(three.map((r) => r.statusCode).sort(), [200, 200, 429]);
    const refused = three.find((r) => r.statusCode === 429)!;
    assert.equal((refused.json() as { code: string }).code, "pine_busy");
    assert.equal((await app.inject({ method: "POST", url: "/api/pine/compile", payload })).statusCode, 200, "free again");
  } finally {
    await app.close();
  }
  const gone = new AbortController();
  gone.abort();
  assert.equal(await compilePineInWorker("//@version=5\nindicator(\"x\")\nplot(close)", undefined, gone.signal), null);
  await drained(compilePoolState);
});
