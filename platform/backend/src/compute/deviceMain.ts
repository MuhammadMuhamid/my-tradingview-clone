/**
 * `npm run compute-device`: run this account's queued research on THIS
 * computer (OWNER17:CMP-06). Outbound only; it opens no port.
 *
 *   TRADING_SCENE_URL                 the Platform (https, or http on this computer only)
 *   TRADING_SCENE_DEVICE_TOKEN_FILE   a file holding the computer's key (chmod 600; preferred)
 *   TRADING_SCENE_DEVICE_TOKEN        the key itself, if no file is used
 *   COMPUTE_DEVICE_LANES              runs at once (default 1; at most this computer's
 *                                     BACKTEST_MAX_CONCURRENT_RUNS pool)
 *   BACKTEST_MAX_CONCURRENT_RUNS, NATIVE_WORKER_HEAP_MB, NATIVE_RUN_TIME_BUDGET_MS
 *                                     this computer's own limits (CMP-02)
 *   COMPUTE_DEVICE_STOP_GRACE_MS      on SIGTERM/SIGINT, how long a run in progress may
 *                                     still finish and upload before it is handed back
 *                                     (default 10000; CMP-08). A second signal exits at once.
 *   COMPUTE_DEVICE_INPUT_CACHE_MB     memory for market data columns kept between runs, so
 *                                     the next setting of a search is not sent them again
 *                                     (default 64; 0 keeps none; at most 1024; CMP-11)
 *   COMPUTE_DEVICE_RECIPES            OWNER17:D1: "0" stops this computer taking research
 *                                     recipe runs; otherwise, while this computer's own Research
 *                                     service answers (RESEARCH_CONTROLLER_URL, loopback only,
 *                                     default http://127.0.0.1:8765; RESEARCH_CONTROLLER_TOKEN), it
 *                                     runs the account's queued recipes there, one at a time
 *
 * To keep it running without any browser page or open Terminal, install it as
 * a user service: platform/scripts/compute-device-service.sh (CMP-08).
 *
 * The key comes from Research → Computers (POST /api/compute/devices) and is never printed.
 */
// OWNER17:CMP-06 review H1: first, before the engine loads (Node 26 Maglev miscompile).
import { maglevMitigation, maglevSentence } from "../runtime/v8Mitigation";
import { declareDeviceRunnerProcess } from "./executionMode";
import { platformUrl, readToken } from "../mcp/main";
import { BACKTEST_MAX_CONCURRENT } from "../pine/runInWorker";
import { startDeviceRunner } from "./deviceRunner";

function main(): void {
  // This process is the account's own computer: it is the executor, whatever its NODE_ENV.
  declareDeviceRunnerProcess();
  const url = platformUrl(process.env);
  let token: string;
  try {
    token = readToken({ TRADING_SCENE_TOKEN_FILE: process.env.TRADING_SCENE_DEVICE_TOKEN_FILE,
      TRADING_SCENE_TOKEN: process.env.TRADING_SCENE_DEVICE_TOKEN });
  } catch (e) {
    throw new Error(`${(e as Error).message.replace(/TRADING_SCENE_TOKEN/g, "TRADING_SCENE_DEVICE_TOKEN")}`);
  }
  const requested = Number(process.env.COMPUTE_DEVICE_LANES ?? 1);
  const lanes = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, BACKTEST_MAX_CONCURRENT) : 1;
  const runtime = maglevMitigation();
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event: "runtime",
    node: runtime.node, v8: runtime.v8, maglev: runtime.maglev, affected: runtime.affected, note: maglevSentence(runtime) })}\n`);
  const grace = Number(process.env.COMPUTE_DEVICE_STOP_GRACE_MS ?? 10_000);
  const stopGraceMs = Number.isFinite(grace) && grace >= 0 ? Math.min(grace, 120_000) : 10_000;
  const cacheMb = Number(process.env.COMPUTE_DEVICE_INPUT_CACHE_MB ?? 64);
  const inputCacheMb = Number.isFinite(cacheMb) && cacheMb >= 0 ? Math.min(cacheMb, 1024) : 64;
  const recipes = (process.env.COMPUTE_DEVICE_RECIPES ?? "").trim() !== "0";
  const runner = startDeviceRunner({ url, token, lanes, stopGraceMs, inputCacheMb, recipes });
  // CMP-08: the first signal stops gracefully (finish or hand back); a second, or a stop that hangs, exits.
  let signalled = false;
  const stop = (): void => {
    if (signalled) process.exit(0);
    signalled = true;
    runner.stop();
    setTimeout(() => process.exit(0), stopGraceMs + 15_000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  void runner.done.then((why) => process.exit(why === "stopped" ? 0 : 2));
}

try {
  main();
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(1);
}
