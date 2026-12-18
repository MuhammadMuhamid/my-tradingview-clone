/**
 * Deleting an account, genuinely (owner decision OD-6, migration 054).
 *
 * One transaction, with the account row and its membership rows locked:
 *  - refused (`membership_active`) while the account has an approved seat in a
 *    cohort that is open, running or settling, or money not settled to zero
 *    (`packages.membershipBlocksDeletion`);
 *  - memberships with no ledger rows (a join request, a rejection) are deleted;
 *  - the rest get one opaque `former_member_ref` and outlive the account with
 *    `user_id` NULL, so the append-only ledger keeps every amount;
 *  - the users row is deleted. Foreign keys do the rest (`tests/accountDeletionDb.test.ts`
 *    holds every one of them to its rule): watchlists, layouts, scripts,
 *    drawings, pane studies, push devices, alerts with their events and outbox,
 *    verification links, recovery codes, sign-in history and step-up grants go
 *    with it; `admin_audit.actor`, `ledger_entries.recorded_by`,
 *    `memberships.decided_by` and `packages.created_by` become NULL.
 *
 * The account's own Shariah work goes with it too (review L6, migration 082),
 * the same rule as its scripts and backtests: publications and the evidence
 * links they cite, evidence notes, snapshots, research batches with their
 * files, assets and decisions, and Mode changes. That history is append-only
 * and has no foreign key to users, so it is removed here, after the users row,
 * under the transaction-local `shariah.erasing_account`; the guard admits only
 * that account's rows, only while the account no longer exists. Shared legacy
 * records (no owner) and every other account's history are never touched.
 *
 * Only the installation owner account (`ADMIN_USER_ID`, the built-in account
 * every pre-account row belongs to) is never deleted (OWNER17:LANE-D, inventory
 * §4.10, owner default). Any other account — one given the operator capability
 * (`role = 'admin'`, scripts/setRole.ts) included — follows this same rule.
 *
 * OWNER17:ACCT-E: refused (`trading_open`) while the account has an open
 * position, a working order or another unresolved trading obligation, here or
 * on the Execution Bot. Nothing is closed or cancelled to allow it. When clear
 * it runs in three steps, so the one irreversible step (the Bot's) never
 * leaves an untruthful or stuck state (review M2):
 *   1. transaction A (committed): re-check under lock, stop and disarm every
 *      automation of the account — from here nothing can be emitted for it;
 *   2. the Bot retires the account (pauses bots, erases keys; idempotent);
 *   3. transaction B: re-check, mark the automations `owner_deleted_at`, drop
 *      the stored Bot secrets, the memberships work, delete the users row.
 * A Bot refusal after step 1 leaves the account with its automations stopped
 * (`bot_refused`); a lost Bot reply or a failure in step 3 leaves it existing
 * with the Bot side possibly or certainly retired (`incomplete_*`). Each
 * outcome is said exactly to the user, and asking again finishes the job.
 *
 * Kept afterwards: audit rows naming the account only by its uuid in `target`
 * (no email or name is stored there), and the anonymous membership and ledger
 * rows for settled money.
 */
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/pool";
import { membershipBlocksDeletion } from "./packages";
import { ADMIN_USER_ID } from "./users";
import {
  botTradingBlockers, platformTradingBlockers, retireOnBot, retirePlatformTrading, stopAutomations,
  type TradingBlocker,
} from "./accountRetirement";

export type DeletionOutcome = "deleted" | "not_found" | "installation_owner" | "membership_active" | "trading_open"
  /** OWNER17:ACCT-E review M2: the automations were stopped; the Bot then refused (nothing else changed). */
  | "bot_refused"
  /** No definite Bot answer after step 1: the Bot side may already be retired. The account still exists. */
  | "incomplete_bot_unknown"
  /** The Bot side was retired, but the deletion here did not finish. The account still exists. */
  | "incomplete_bot_retired";

/** The one account that is never deleted: the installation owner's. */
export const isUndeletable = (userId: string): boolean => userId === ADMIN_USER_ID;

/** Test seam (review M2): runs inside transaction B, after the Bot retired the account. */
export const deletionSeams: { afterBotRetire?: () => Promise<void> } = {};

/** OWNER17:ACCT-E: what still stops deletion, here and on the Execution Bot (empty = nothing). */
export async function tradingBlockers(userId: string): Promise<{ blockers: TradingBlocker[]; botRetired: boolean }> {
  const client = await pool.connect();
  try {
    const bot = await botTradingBlockers(userId);
    return { blockers: [...await platformTradingBlockers(client, userId), ...bot.blockers], botRetired: bot.retired };
  } finally {
    client.release();
  }
}

/** A read-only look before asking for a credential, so a code is not spent on a refusal. */
export async function deletionBlocked(userId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    return await membershipBlocksDeletion(client, userId);
  } finally {
    client.release();
  }
}

/**
 * Review L6: the deleted account's own Shariah history, children before
 * parents. Runs inside the deleting transaction, after the users row is gone
 * (the account's current records, Mode and review policy cascade with it).
 */
async function eraseShariahWork(client: PoolClient, userId: string): Promise<void> {
  await client.query("SELECT set_config('shariah.erasing_account', $1, true)", [userId]);
  const batches = "SELECT batch_id FROM shariah_research_batches WHERE created_by_user = $1";
  await client.query(`DELETE FROM shariah_research_decisions WHERE batch_id IN (${batches})`, [userId]);
  await client.query(`DELETE FROM shariah_research_batch_assets WHERE batch_id IN (${batches})`, [userId]);
  await client.query(`DELETE FROM shariah_research_batch_files WHERE batch_id IN (${batches})`, [userId]);
  await client.query("DELETE FROM shariah_research_batches WHERE created_by_user = $1", [userId]);
  await client.query(
    `DELETE FROM shariah_universe_snapshot_entries
      WHERE snapshot_id IN (SELECT snapshot_id FROM shariah_universe_snapshots WHERE owner_user_id = $1)`, [userId]);
  await client.query("DELETE FROM shariah_universe_snapshots WHERE owner_user_id = $1", [userId]);
  await client.query(
    `DELETE FROM shariah_publication_evidence
      WHERE publication_id IN (SELECT publication_id FROM shariah_publications WHERE owner_user_id = $1)`, [userId]);
  await client.query("DELETE FROM shariah_publications WHERE owner_user_id = $1", [userId]);
  await client.query("DELETE FROM shariah_evidence WHERE created_by_user = $1", [userId]);
  await client.query("DELETE FROM shariah_mode_changes WHERE user_id = $1", [userId]);
  await client.query("SELECT set_config('shariah.erasing_account', '', true)");
}

export async function deleteAccount(userId: string,
  /** How the user confirmed, for the Bot's actor claim; `session` when the account has no credential. */
  confirmedBy: { method: "totp" | "password" | "session"; at: string } = { method: "session", at: new Date().toISOString() },
): Promise<DeletionOutcome> {
  // Step 1 (transaction A): checks under lock, then stop and disarm the automations; committed.
  const first = await inTransaction(async (client) => {
    const checked = await lockAndCheck(client, userId);
    if (checked) return checked;
    await stopAutomations(client, userId);
    return null;
  });
  if (first) return first;
  // Step 2: the Bot (irreversible, idempotent).
  const bot = await retireOnBot(userId, confirmedBy);
  if (!bot.ok) return "refused" in bot ? "bot_refused" : "incomplete_bot_unknown";
  // Step 3 (transaction B): finish here. Any failure leaves a retryable, truthfully reported state.
  try {
    return await inTransaction(async (client) => {
      const checked = await lockAndCheck(client, userId);
      if (checked) return checked === "not_found" ? "not_found" : "incomplete_bot_retired";
      await deletionSeams.afterBotRetire?.();
      await retirePlatformTrading(client, userId, bot.botIds);
      await client.query(
        `DELETE FROM memberships m WHERE m.user_id = $1
            AND NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.membership_id = m.id)`, [userId]);
      await client.query("UPDATE memberships SET former_member_ref = $2 WHERE user_id = $1",
        [userId, `former-${randomBytes(4).toString("hex")}`]);
      const deleted = await client.query("DELETE FROM users WHERE id = $1 AND id <> $2", [userId, ADMIN_USER_ID]);
      if ((deleted.rowCount ?? 0) > 0) await eraseShariahWork(client, userId);
      return (deleted.rowCount ?? 0) > 0 ? "deleted" : "not_found";
    });
  } catch {
    return "incomplete_bot_retired";
  }
}

/** The account row, its memberships and its automations locked, and every refusal re-checked. */
async function lockAndCheck(client: PoolClient, userId: string): Promise<DeletionOutcome | null> {
  // OWNER17:LANE-D: only the installation owner account is never deleted.
  if (isUndeletable(userId)) return "installation_owner";
  const { rows } = await client.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
  if (!rows[0]) return "not_found";
  await client.query("SELECT id FROM memberships WHERE user_id = $1 FOR UPDATE", [userId]);
  if (await membershipBlocksDeletion(client, userId)) return "membership_active";
  // OWNER17:ACCT-E: the automations are locked before their signals are counted (review M1).
  await client.query("SELECT id FROM deployments WHERE owner_user_id = $1 FOR UPDATE", [userId]);
  if ((await platformTradingBlockers(client, userId)).length) return "trading_open";
  return null;
}

/** One transaction; a callback answer other than null for step 1 rolls back (a refusal changes nothing). */
async function inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query(result === null || result === "deleted" ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}
