// OWNER17:CMP-06 review H1: first, before any engine module loads (Node 26 Maglev miscompile).
import { maglevMitigation, maglevSentence } from "./runtime/v8Mitigation";
import { config } from "./config";
import { startExecutionNotifier } from "./botExecutions/notifier";
import { startPackageScheduler } from "./packages/scheduler";
import { migrate } from "./db/migrate";
import { waitForDatabase } from "./db/dbReady";
import { closePool } from "./db/pool";
import { buildServer } from "./api/server";
import { watchStalls } from "./runtime/stallWatch";
import { startBacktestWorker, startComputeControl } from "./engine/worker";
import { computeExecution, computeExecutionProblem, isHostedControlOnly } from "./compute/executionMode";
import { searchLimitsSummary } from "./optimizer/searchLimits";
import { LiveRunner } from "./engine/liveRunner";
import { MaAlertRunner } from "./engine/maAlertRunner";
import { providerRegistry } from "./market/providers";
import { marketDataReach } from "./data/marketDataReach";
import { alertEvaluation } from "./alerts/evaluationGate";
import * as pushRepo from "./repositories/pushSubscriptions";
import { encryptLegacySecrets } from "./repositories/deployments";
import { seedIndicatorLibrary } from "./pine/librarySeed";
import { syncMissingActiveInstrumentMetadata } from "./data/instrumentMetadata";

async function main(): Promise<void> {
  /*
   * Wait for the database before migrating.
   *
   * A deploy snapshots RDS and then rolls the containers, so the backend can
   * start against a database that is briefly unresponsive. The runtime pool's
   * 5 s connection timeout is deliberate — workers must fail fast rather than
   * block on a dead connection — but applying it to the boot migration turned
   * a database that was slow for a minute into a deploy that was down for
   * twenty, each restart re-running the same five-second gamble.
   *
   * Only CONNECTION failures are waited on; anything carrying a SQLSTATE is
   * rethrown at once, so a genuinely bad migration still crashes immediately
   * and legibly instead of two minutes later.
   *
   * Logged to the console rather than `app.log`, because the server does not
   * exist yet — and silence during a two-minute wait is indistinguishable from
   * a hang.
   */
  await waitForDatabase({
    onRetry: ({ attempt, attempts, delayMs, error }) => {
      console.warn(
        `database not ready (attempt ${attempt}/${attempts}): ${error.message}; ` +
        `retrying in ${delayMs}ms`
      );
    },
  });
  const applied = await migrate();
  const encrypted = await encryptLegacySecrets();
  // The LiveRunner needs a logger; routes need the runner. Break the cycle with
  // a lazy getter — routes only touch the runner at request time, by when it exists.
  // Assigned below, after buildServer captures the getter. Not a const.
  // eslint-disable-next-line prefer-const
  let runner: LiveRunner | undefined;
  const app = buildServer(() => {
    if (!runner) throw new Error("live runner not initialized");
    return runner;
  });
  runner = new LiveRunner(app.log);
  // R25 reliability: a blocked API thread is logged with what was in flight across it.
  watchStalls(app, app.log);
  if (applied.length > 0) {
    app.log.info({ applied }, "database migrations applied");
  }

  try {
    const synced = await syncMissingActiveInstrumentMetadata();
    if (synced > 0) {
      app.log.info({ synced }, "missing instrument metadata synchronized");
    }
  } catch (cause) {
    // Public market metadata is a capability dependency, not a startup
    // dependency. The catalog keeps its honest null precision and a later
    // catalog/chart request retries through the same idempotent seam.
    app.log.warn({ err: cause }, "instrument metadata sync failed; the backend continues");
  }

  /*
   * The shipped Pine library, installed on boot.
   *
   * Here rather than as a manual step somebody has to remember after a deploy:
   * a new installation should have the built-in scripts, and an upgraded one
   * should get whatever the new build ships. It is safe to run every time —
   * `seedIndicatorLibrary` writes only what the library itself installed and
   * left unedited, and does nothing at all on the second and subsequent boots.
   *
   * A failure is logged, never fatal. A library that cannot be installed is a
   * missing convenience; a backend that will not start because of one is an
   * outage.
   */
  try {
    const seeded = await seedIndicatorLibrary();
    if (seeded.installed > 0 || seeded.updated > 0) {
      app.log.info(
        { installed: seeded.installed, updated: seeded.updated, kept: seeded.kept },
        "pine library seeded");
    }
    if (seeded.kept > 0) {
      // Said out loud: a user's edited copy is deliberately not refreshed, and
      // an operator wondering why a shipped fix has not appeared needs to know.
      app.log.info(
        { kept: seeded.results.filter((r) => r.outcome.startsWith("kept")).map((r) => r.name) },
        "pine library left user-owned scripts alone");
    }
    if (seeded.failed.length > 0) {
      app.log.error({ failed: seeded.failed }, "pine library entries failed to compile");
    }
  } catch (cause) {
    app.log.error({ err: cause }, "pine library seeding failed; the backend continues");
  }
  if (encrypted > 0) app.log.info({ encrypted }, "legacy deployment credentials encrypted");

  await app.listen({ host: config.host, port: config.port });
  // X-05: the startup half of the proxy warning (the request half is in rateLimit.ts).
  if (config.isProduction && !config.trustProxy) {
    app.log.warn({ setting: "TRUST_PROXY" }, "TRUST_PROXY is off: behind a reverse proxy, every client shares one "
      + "sign-in rate-limit bucket per address (per-account limits still apply). See docs/SECURITY-POSTURE.md (X-05).");
  }
  if (!config.acceptLegacyAdminSession) app.log.info("pre-accounts admin cookies are refused (LEGACY_ADMIN_SESSION=reject)");
  // R25 security audit F-PLAT-3: the default stays `accept` (owner decision; tests and the preview rely on
  // it), but a production instance says so once — such a cookie survives sign-out and sign-out everywhere.
  else if (config.isProduction) {
    app.log.warn({ setting: "LEGACY_ADMIN_SESSION" }, "pre-accounts admin cookies are still accepted; they cannot be "
      + "revoked by signing out. Set LEGACY_ADMIN_SESSION=reject once the administrator has signed in again. "
      + "See docs/SECURITY-POSTURE.md (X-06(a)).");
  }

  // OWNER17:CMP-04 / ACCT-A: the one search/backtest limit set, and any setting ignored, lowered or deprecated, stated once.
  {
    const limits = searchLimitsSummary();
    app.log.info({ limits: limits.limits, queuedCombinations: limits.queuedCombinations,
      activeBacktests: limits.activeBacktests, candlesPerBacktest: limits.candlesPerBacktest,
      ceilings: limits.ceilings, machine: limits.machine, cores: limits.cores }, "search limits");
    // Review LOW-5: the setting is the note's first word (a "raised to" note has no "=").
    for (const note of limits.notes) app.log.warn({ setting: /^[A-Z0-9_]+/.exec(note)?.[0] ?? null }, note);
  }

  /*
   * OWNER17:CMP-06: research runs here only when this server is a local
   * install (COMPUTE_EXECUTION=local). Hosted control only: no in-process
   * worker whatever WORKER_ENABLED says; jobs wait for the account's own
   * computers, and only the lease/stale sweep runs here.
   */
  {
    const runtime = maglevMitigation();
    (runtime.unsafe ? app.log.error.bind(app.log) : app.log.info.bind(app.log))(
      { node: runtime.node, v8: runtime.v8, maglev: runtime.maglev, affected: runtime.affected }, maglevSentence(runtime));
    const problem = computeExecutionProblem();
    if (problem) app.log.error({ setting: "COMPUTE_EXECUTION", mode: computeExecution() }, problem);
    app.log.info({ computeExecution: computeExecution() }, isHostedControlOnly()
      ? "research runs only on the accounts' enrolled computers; this server runs none"
      : "research runs on this server");
  }
  if (isHostedControlOnly()) {
    if (process.env.WORKER_ENABLED === "true") {
      app.log.error({ setting: "WORKER_ENABLED" }, "WORKER_ENABLED=true is ignored: this server is hosted control only");
    }
    startComputeControl(app.log);
  } else if (process.env.WORKER_ENABLED !== "false") {
    startBacktestWorker(app.log);
    app.log.info("backtest worker started");
  }

  // OPT-IN. See config.liveRunnerEnabled for why this inverted (X-06).
  if (config.liveRunnerEnabled) {
    await runner.start();
  } else {
    app.log.warn(
      "live runner DISABLED — set LIVE_RUNNER_ENABLED=true to emit real signals"
    );
  }

  // Independent of the strategy live runner: MA alerts must keep watching even
  // when no strategy deployment is active.
  let maAlerts: MaAlertRunner | undefined;
  if (alertEvaluation().enabled) {
    maAlerts = new MaAlertRunner(app.log, { registry: providerRegistry });
    await maAlerts.start();
    // AL-01 review F6: the Alerts page says when Binance refuses this host
    // (`knownMarketDataReach`); one cached public ping, kept warm here.
    void marketDataReach().catch(() => undefined);
    setInterval(() => void marketDataReach().catch(() => undefined), 60_000).unref();
  }

  /**
   * Age out subscriptions that have stopped re-registering.
   *
   * Runs beside the alert runner rather than inside it: pruning is about the
   * device list, not about evaluating a bar, and a failure here must never
   * take the runner down with it.
   */
  const staleDays = Number(process.env.PUSH_STALE_DAYS ?? 30);
  let pruneTimer: NodeJS.Timeout | undefined;
  if (Number.isFinite(staleDays) && staleDays > 0) {
    const prune = async () => {
      try {
        const removed = await pushRepo.pruneUnseen(staleDays);
        if (removed > 0) {
          app.log.warn(
            { removed, staleDays },
            "pruned push subscriptions that stopped re-registering"
          );
        }
      } catch (err) {
        // A prune that fails is a stale device list, not an outage.
        app.log.warn({ err: (err as Error).message }, "push subscription prune failed");
      }
    };
    void prune();
    pruneTimer = setInterval(() => void prune(), 24 * 60 * 60 * 1000);
    pruneTimer.unref();
  }

  // P-81: an observer of the Bot's confirmed executions; never a trading path.
  const stopExecutionNotifier = config.botExecutionNotificationsEnabled
    ? startExecutionNotifier(app.log) : undefined;

  // Packages are retired (§8.4): this starts only if cohorts still hold recorded
  // member money, and then only finishes those. Never trades or moves money.
  const stopPackageScheduler = config.packageSchedulerEnabled ? startPackageScheduler(app.log) : undefined;

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    runner?.stop();
    maAlerts?.stop();
    stopExecutionNotifier?.();
    stopPackageScheduler?.();
    if (pruneTimer) clearInterval(pruneTimer);
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
