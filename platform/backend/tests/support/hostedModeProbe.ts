/**
 * OWNER17:CMP-06 test support: run in a CHILD process started with
 * COMPUTE_EXECUTION=devices (the mode is fixed when the module loads). Calls
 * every in-process research entry point and prints, as one JSON line, what
 * each did. The database pool is replaced by one that records every query,
 * and `fetch` by one that records every call, so "refused before touching
 * anything" is observable. SYNTHETIC FIXTURE bars only.
 */
import { writeSync } from "node:fs";
import { pool } from "../../src/db/pool";
import { syntheticInput } from "./nativeSynthetic";

const queries: string[] = [];
(pool as unknown as { query: (sql: string) => Promise<never> }).query = async (sql: string) => {
  queries.push(String(sql).slice(0, 60));
  throw new Error("the probe's database refuses every query");
};
const fetches: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  fetches.push(String(url));
  throw new Error("the probe refuses the network");
}) as typeof fetch;

type Outcome = { refused: boolean; message: string };
async function attempt(fn: () => unknown): Promise<Outcome> {
  try {
    await fn();
    return { refused: false, message: "ran" };
  } catch (e) {
    return { refused: (e as Error).constructor.name === "HeavyWorkRefused", message: (e as Error).message };
  }
}

async function main(): Promise<void> {
  const mode = await import("../../src/compute/executionMode");
  const worker = await import("../../src/engine/worker");
  const repo = await import("../../src/repositories/backtests");
  const { executeBacktest } = await import("../../src/engine/backtester");
  const { executePineCombination } = await import("../../src/pine/searchCombination");
  const run = await import("../../src/pine/runInWorker");
  const Fastify = (await import("fastify")).default;
  const { researchGatewayRoutes } = await import("../../src/api/routes/researchGateway");

  const quiet = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, fatal: () => {}, trace: () => {},
    child: () => quiet, level: "silent", silent: () => {} };
  const row = {
    id: "00000000-0000-4000-8000-000000000009", strategyId: 7, configId: null, symbol: "BTCUSDT", timeframe: "1h",
    startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-02-01T00:00:00.000Z", params: {}, initialCapital: 1000,
    commissionPct: 0.1, slippageTicks: 2, holdoutFraction: 0.2, status: "running", optimizationRunId: null,
  } as never;
  const pineRow = { ...(row as object), strategyId: null, optimizationRunId: "00000000-0000-4000-8000-00000000000a",
    pineRevision: 1 } as never;
  const input = syntheticInput("ma_rr_v9", "1h", 300, { btcEnable: false });
  const bars = input.feeds.find((f) => f.interval === "1h")!;
  const pineReq = { source: "//@version=5\nstrategy(\"p\")\nplot(close)", bars, startIdx: 0, endIdx: bars.length - 1,
    broker: null, timeBudgetMs: 5_000 };

  const out: Record<string, unknown> = { mode: mode.computeExecution() };
  out.startBacktestWorker = await attempt(() => worker.startBacktestWorker(quiet as never, { pollMs: 10 }));
  out.processNextBacktest = await attempt(() => worker.processNextBacktest(quiet, async () => { throw new Error("executed"); }));
  out.claimNextQueued = await attempt(() => repo.claimNextQueued());
  out.executeBacktest = await attempt(() => executeBacktest(row));
  out.executeBacktestInThread = await attempt(() => executeBacktest(row, () => {}, { inThread: true }));
  out.executeQueuedRow = await attempt(() => worker.executeQueuedRow(row, () => {}));
  out.executePineCombination = await attempt(() => executePineCombination(pineRow));
  out.runNativeInWorker = await attempt(() => run.runNativeInWorker(input));
  out.runPineInWorkerQueue = await attempt(() => run.runPineInWorker(pineReq, undefined, "queue"));
  // No ordinary-user override: the environment changed after start-up changes nothing.
  process.env.COMPUTE_EXECUTION = "local";
  out.afterEnvChange = await attempt(() => run.runNativeInWorker(input));
  out.modeAfterEnvChange = mode.computeExecution();
  // A chart / editor run (interactive pool) is chart computation and stays available.
  const chart = await run.runPineInWorker({ ...pineReq, source: "//@version=5\nindicator(\"i\")\nplot(close)" });
  out.interactivePine = chart.kind;

  // The entry points above ran before this line: what they asked of the database.
  const entryPointQueries = [...queries];
  const app = Fastify({ logger: false });
  await app.register(researchGatewayRoutes);
  const res = await app.inject({ method: "POST", url: "/api/research/optimize/runs",
    payload: { treeId: "full3y1h", symbols: ["BTCUSDT"], effort: "quick" } });
  out.gatewayStart = { status: res.statusCode, code: (res.json() as { code?: string }).code };
  await app.close();

  out.queueThreadsUsed = run.backtestPoolState();
  out.queries = entryPointQueries;
  // OWNER17:D1: a hosted gateway start queues in the database for the account's computers (never a Research service here).
  out.gatewayQueries = queries.slice(entryPointQueries.length);
  out.fetches = fetches;
  // Synchronous: process.exit() drops what an async pipe write has not flushed, and this line can pass
  // the 64 KiB pipe buffer when the queue worker loops for a while (R25: seen at load ~90).
  writeSync(1, `${JSON.stringify(out)}\n`);
  process.exit(0);
}

void main().catch((e) => {
  writeSync(1, `${JSON.stringify({ crashed: (e as Error).stack })}\n`);
  process.exit(1);
});
