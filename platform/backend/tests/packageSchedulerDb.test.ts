/**
 * The package scheduler against PostgreSQL, since Packages were retired
 * (owner mission §8.4, X-21): it schedules no cohort for any package, and it
 * is not started at all unless some cohort is unfinished. A cohort with
 * recorded member money still finishes exactly as before (starts on time,
 * waits for open trades, settles at the same value), so retirement strands
 * nobody's money; a cohort nobody funded is still cancelled at its start, so
 * an approved seat in it never locks the member's account (REVIEW M1). Safe
 * to run twice or from two places at once.
 *
 * Runs in its OWN database, for the reason `accountsDb.test.ts` gives.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const base = new URL(process.env.DATABASE_URL ?? "postgres://platform:platform@127.0.0.1:5433/platform_test");
const target = `${base.pathname.replace(/^\//, "") || "platform_test"}_package_scheduler`;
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

const quiet = { info: () => {}, warn: () => {} };
const recorder = () => {
  const lines: { level: "info" | "warn"; obj: object; msg: string }[] = [];
  return { lines, info: (obj: object, msg: string) => lines.push({ level: "info", obj, msg }),
    warn: (obj: object, msg: string) => lines.push({ level: "warn", obj, msg }) };
};

test("package scheduler (retired)", async (t) => {
  const skip = await prepare();
  if (skip && !process.env.CI) { t.skip(skip); return; }
  assert.equal(skip, null, skip ?? "");

  const { migrate } = await import("../src/db/migrate");
  const { closePool, query } = await import("../src/db/pool");
  const repo = await import("../src/repositories/packages");
  const { runPackageSchedulerOnce, startPackageScheduler } = await import("../src/packages/scheduler");
  const { ADMIN_USER_ID, createUser } = await import("../src/repositories/users");
  const { deleteAccount, deletionBlocked } = await import("../src/repositories/accountDeletion");
  after(() => closePool());
  await migrate();

  const admin = ADMIN_USER_ID;
  const strategyId = (await query<{ id: number }>("SELECT id FROM strategies ORDER BY id LIMIT 1")).rows[0]!.id;
  const btc = (await query<{ id: string }>(
    "INSERT INTO deployments (strategy_id, symbol, timeframe, params) VALUES ($1, 'BTCUSDT', '15m', '{}') RETURNING id",
    [strategyId])).rows[0]!.id;

  const cohortsOf = async (packageId: string) => (await query<{ id: string; starts_at: Date; status: string }>(
    "SELECT id, starts_at, status FROM cohorts WHERE package_id = $1 ORDER BY starts_at", [packageId])).rows;
  // A tick that found another holding the lock (the started scheduler's own
  // first tick, say) did nothing; try again until this one ran.
  const tickAt = async (at: Date) => {
    for (;;) {
      const tick = await runPackageSchedulerOnce(quiet, at);
      if (!tick.skipped) return tick;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const ledgerRows = async () => Number((await query<{ n: string }>("SELECT count(*) AS n FROM ledger_entries")).rows[0]!.n);

  // Records as an earlier release would have left them: an ACTIVE package with
  // two upcoming terms, and a paused one. The terms are in 2099 so that
  // `startPackageScheduler`'s first tick (on the real clock) never acts on them;
  // only the ticks below, at the times they name, do.
  const now = new Date("2099-11-13T10:00:00Z");
  const active = await repo.createPackage({ name: "Half", term: "half_month", minAmount: "0", tradePercent: "25", actor: admin });
  await repo.attachDeployment(active, btc, admin);
  await query("UPDATE packages SET status = 'active' WHERE id = $1", [active]);
  const paused = await repo.createPackage({ name: "Paused", term: "month", minAmount: "0", tradePercent: "25", actor: admin });

  await t.test("with no unfinished cohort it is not started, and no package gets a term", async () => {
    const log = recorder();
    const stop = startPackageScheduler(log, 10);
    assert.equal(await stop.started, false, "not started");
    stop();
    assert.deepEqual(log.lines.map((l) => [l.level, l.msg]), [["info", "Packages are retired; the cohort scheduler is not started"]]);
    assert.deepEqual((await tickAt(now)).advanced, []);
    assert.equal((await cohortsOf(active)).length, 0, "an active package is no longer kept two terms ahead");
    assert.equal((await cohortsOf(paused)).length, 0);
  });

  const first = await repo.scheduleNextCohort(active, now);
  const second = await repo.scheduleNextCohort(active, now);
  // A cohort that starts earlier, with Bob's approved seat and no deposit.
  const early = await repo.createPackage({ name: "Early", term: "half_month", minAmount: "0", tradePercent: "25", actor: admin });
  const earlyCohort = await repo.scheduleNextCohort(early, new Date("2099-10-20T00:00:00Z"));
  const bob = (await createUser({ email: "bob@example.com", displayName: "Bob" })).id;
  await repo.addMember(bob, earlyCohort, admin, new Date("2099-10-20T00:00:00Z"));

  await t.test("REVIEW M1: an unfunded cohort is still cancelled at its start (no ledger row), so its approved member can delete the account", async () => {
    const log = recorder();
    const stop = startPackageScheduler(log, 60_000);
    assert.equal(await stop.started, true, "started: unfinished cohorts exist, though none holds money");
    stop();
    assert.deepEqual([log.lines[0]!.level, log.lines[0]!.obj], ["info", { cohorts: 3 }]);
    assert.match(log.lines[0]!.msg, /only cancels the remaining unfunded cohorts/);
    assert.equal(await deletionBlocked(bob), true, "an approved seat in an unfinished cohort blocks deletion");
    const before = await ledgerRows();
    const tick = await tickAt(new Date("2099-11-10T00:00:00Z"));
    assert.deepEqual(tick.advanced, [{ cohortId: earlyCohort, status: "cancelled" }]);
    assert.equal(await ledgerRows(), before, "cancelling records no money");
    assert.deepEqual((await cohortsOf(active)).map((c) => c.status), ["open", "open"], "not due yet, and no term added");
    assert.equal((await cohortsOf(early)).length, 1, "no next term after the cancelled one");
    assert.equal(await deletionBlocked(bob), false);
    assert.equal(await deleteAccount(bob), "deleted", "the member is not locked in");
  });

  let tradeId = "";
  await t.test("a cohort holding recorded money still starts on time, and only that one; no new term is added", async () => {
    const alice = (await createUser({ email: "alice@example.com", displayName: "Alice" })).id;
    const m = await repo.requestMembership(alice, first, now);
    await repo.decideMembership(m, true, admin);
    await repo.recordDeposit({ membershipId: m, amount: "500", reference: "tx", actor: admin, idempotencyKey: "dep-sched-1", now });
    const log = recorder();
    const stop = startPackageScheduler(log, 60_000);
    assert.equal(await stop.started, true, "started, because money is held");
    stop();
    assert.equal(log.lines[0]!.level, "warn");
    assert.match(log.lines[0]!.msg, /still hold recorded member money.*owner decision/);
    assert.deepEqual(log.lines[0]!.obj, { unfinished: 1, unpaid: 0, cohorts: 2 });

    const before = await ledgerRows();
    const tick = await tickAt(new Date("2099-11-15T19:00:00Z"));
    assert.deepEqual(tick.advanced, [{ cohortId: first, status: "running" }]);
    assert.deepEqual((await cohortsOf(active)).map((c) => [c.id, c.status]), [[first, "running"], [second, "open"]],
      "the unfunded next term is untouched, and none is added");
    const row = (await query<{ opening_capital: string }>("SELECT opening_capital::text AS opening_capital FROM cohorts WHERE id = $1", [first])).rows[0]!;
    assert.equal(row.opening_capital, "500.00000000", "the start fixes opening capital as before");
    assert.equal(await ledgerRows(), before, "the scheduler records no money");
    tradeId = (await query<{ id: string }>(
      "INSERT INTO cohort_trades (cohort_id, deployment_id, symbol, quote_spent) VALUES ($1, $2, 'BTCUSDT', 100) RETURNING id",
      [first, btc])).rows[0]!.id;
  });

  await t.test("two schedulers at once never advance the same cohort twice; again changes nothing", async () => {
    const atEnd = new Date("2099-11-30T19:00:00Z");
    const results = await Promise.all([runPackageSchedulerOnce(quiet, atEnd), runPackageSchedulerOnce(quiet, atEnd)]);
    assert.equal(results.flatMap((r) => r.advanced).filter((a) => a.cohortId === first).length, 1);
    assert.equal((await query<{ status: string }>("SELECT status FROM cohorts WHERE id = $1", [first])).rows[0]!.status, "settling",
      "it ended holding a trade");
    const again = await runPackageSchedulerOnce(quiet, atEnd);
    assert.deepEqual(again.advanced, [{ cohortId: first, status: "settling" }], "still waiting for the trade, nothing changed");
  });

  await t.test("at the end a cohort holding a trade settles only after the trade closes, at the same value as before", async () => {
    await runPackageSchedulerOnce(quiet, new Date("2099-12-01T10:00:00Z"));
    assert.equal((await query<{ status: string }>("SELECT status FROM cohorts WHERE id = $1", [first])).rows[0]!.status, "settling");
    await repo.recordTradeClose({ cohortTradeId: tradeId, pnl: "12.5", sourceType: "test", sourceId: "t1", idempotencyKey: "pnl-sched-1" });
    const tick = await runPackageSchedulerOnce(quiet, new Date("2099-12-01T10:01:00Z"));
    assert.ok(tick.advanced.some((a) => a.cohortId === first && a.status === "settled"));
    const row = (await query<{ closing_value: string }>("SELECT closing_value::text AS closing_value FROM cohorts WHERE id = $1", [first])).rows[0]!;
    assert.equal(row.closing_value, "512.50000000");
  });

  await t.test("once settled it is not started again, and the unpaid value is reported for the owner", async () => {
    const log = recorder();
    const stop = startPackageScheduler(log, 10);
    assert.equal(await stop.started, false);
    stop();
    assert.equal(log.lines[0]!.level, "warn");
    assert.match(log.lines[0]!.msg, /not yet paid out/);
    assert.deepEqual(log.lines[0]!.obj, { unfinished: 0, unpaid: 1 });
    assert.deepEqual(await repo.memberMoneyStillHeld(), { unfinished: 0, unpaid: 1 });
    assert.equal((await query<{ status: string }>("SELECT status FROM packages WHERE id = $1", [active])).rows[0]!.status, "active",
      "no package is changed by the retirement");
  });
});
