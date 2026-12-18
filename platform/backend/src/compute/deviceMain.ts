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
 *
 * The key comes from Profile (POST /api/compute/devices) and is never printed.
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
  const runner = startDeviceRunner({ url, token, lanes });
  const exit = (): never => process.exit(0);
  process.on("SIGINT", exit);
  process.on("SIGTERM", exit);
  void runner.done.then((why) => process.exit(why === "stopped" ? 0 : 2));
}

try {
  main();
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(1);
}
