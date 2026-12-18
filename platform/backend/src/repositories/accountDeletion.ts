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
 * OWNER17:ACCT-E: refused (`trading_open`) while the account has an open
 * position, a working order or another unresolved trading obligation, here or
 * on the Execution Bot; when clear, the Bot retires the account and its
 * automations are stopped and disarmed for good, in this transaction
 * (`accountRetirement.ts`). Nothing is closed or cancelled to allow it.
 *
 * Kept afterwards: audit rows naming the account only by its uuid in `target`
 * (no email or name is stored there), and the anonymous membership and ledger
 * rows for settled money.
 */
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/pool";
import { membershipBlocksDeletion } from "./packages";
import {
  botTradingBlockers, platformTradingBlockers, retireOnBot, retirePlatformTrading, type TradingBlocker,
} from "./accountRetirement";

export type DeletionOutcome = "deleted" | "not_found" | "admin" | "membership_active" | "trading_open";

/** OWNER17:ACCT-E: what still stops deletion, here and on the Execution Bot (empty = nothing). */
export async function tradingBlockers(userId: string): Promise<TradingBlocker[]> {
  const client = await pool.connect();
  try {
    return [...await platformTradingBlockers(client, userId), ...await botTradingBlockers(userId)];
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
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ role: string }>("SELECT role FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (!rows[0]) { await client.query("ROLLBACK"); return "not_found"; }
    if (rows[0].role === "admin") { await client.query("ROLLBACK"); return "admin"; }
    await client.query("SELECT id FROM memberships WHERE user_id = $1 FOR UPDATE", [userId]);
    if (await membershipBlocksDeletion(client, userId)) { await client.query("ROLLBACK"); return "membership_active"; }
    // OWNER17:ACCT-E: re-checked under lock (its automations too), then the Bot retires the account.
    await client.query("SELECT id FROM deployments WHERE owner_user_id = $1 FOR UPDATE", [userId]);
    if ((await platformTradingBlockers(client, userId)).length) { await client.query("ROLLBACK"); return "trading_open"; }
    const bot = await retireOnBot(userId, confirmedBy);
    if (!bot.ok) { await client.query("ROLLBACK"); return "trading_open"; }
    await retirePlatformTrading(client, userId, bot.botIds);
    await client.query(
      `DELETE FROM memberships m WHERE m.user_id = $1
          AND NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.membership_id = m.id)`, [userId]);
    await client.query("UPDATE memberships SET former_member_ref = $2 WHERE user_id = $1",
      [userId, `former-${randomBytes(4).toString("hex")}`]);
    const deleted = await client.query("DELETE FROM users WHERE id = $1 AND role <> 'admin'", [userId]);
    if ((deleted.rowCount ?? 0) > 0) await eraseShariahWork(client, userId);
    await client.query("COMMIT");
    return (deleted.rowCount ?? 0) > 0 ? "deleted" : "not_found";
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}
