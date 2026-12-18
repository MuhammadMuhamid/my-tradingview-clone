/**
 * Changing an account's role. Used by `scripts/setRole.ts`, the audited
 * maintenance command (the Members page that also used it is retired, §8.4).
 *
 * One transaction: the role changes, the session version is bumped (every
 * session of the account ends, so the new role applies from the next sign-in),
 * the account's step-up grants are deleted, and `admin_audit` records
 * `auth.role.changed`. The original administrator's role never changes.
 */
import { pool } from "../db/pool";
import { appendAdminAudit } from "./adminAudit";
import { ADMIN_USER_ID, normaliseEmail, type UserRole } from "./users";

export type ChangeRoleResult =
  | { status: "not_found" }
  | { status: "original_admin" }
  | { status: "unchanged"; userId: string }
  | { status: "changed"; userId: string; from: UserRole; sessionVersion: number };

export async function changeRole(
  target: { email: string } | { id: string },
  role: UserRole,
  by: { actor: string | null; via: "server_script" | "members_page" },
): Promise<ChangeRoleResult> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = "email" in target
      ? await client.query<{ id: string; role: UserRole }>(
        "SELECT id, role FROM users WHERE email = $1 FOR UPDATE", [normaliseEmail(target.email)])
      : await client.query<{ id: string; role: UserRole }>(
        "SELECT id, role FROM users WHERE id = $1 FOR UPDATE", [target.id]);
    const row = rows[0];
    if (!row) { await client.query("ROLLBACK"); return { status: "not_found" }; }
    if (row.id === ADMIN_USER_ID) { await client.query("ROLLBACK"); return { status: "original_admin" }; }
    if (row.role === role) { await client.query("ROLLBACK"); return { status: "unchanged", userId: row.id }; }
    const updated = await client.query<{ session_version: number }>(
      `UPDATE users SET role = $2, session_version = session_version + 1
        WHERE id = $1 RETURNING session_version`, [row.id, role]);
    await client.query("DELETE FROM step_up_grants WHERE user_id = $1", [row.id]);
    await appendAdminAudit(by.actor, "auth.role.changed", `user:${row.id}`,
      { from: row.role, to: role, by: by.via }, client);
    await client.query("COMMIT");
    return { status: "changed", userId: row.id, from: row.role, sessionVersion: updated.rows[0]!.session_version };
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}
