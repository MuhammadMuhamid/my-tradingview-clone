/**
 * Changing an account's role, and the list of accounts the main administrator
 * reviews. Used by `scripts/setRole.ts` (whoever holds the server) and by the
 * main administrator's Members page (`api/routes/members.ts`).
 *
 * One transaction: the role changes, the session version is bumped (every
 * session of the account ends, so the new role applies from the next sign-in),
 * the account's step-up grants are deleted, and `admin_audit` records
 * `auth.role.changed`. The original administrator's role never changes.
 */
import { pool, query } from "../db/pool";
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

export interface MemberRow {
  id: string;
  email: string | null;
  displayName: string;
  role: UserRole;
  emailVerified: boolean;
  signedUpWith: ("password" | "google" | "github")[];
  createdAt: string;
  lastLoginAt: string | null;
  original: boolean;
}

/** Every account, newest sign-up first. */
export async function listMembers(limit = 1000): Promise<MemberRow[]> {
  const { rows } = await query<{
    id: string; email: string | null; display_name: string; role: UserRole; email_verified_at: Date | null;
    has_password: boolean; google: boolean; github: boolean; created_at: Date; last_login_at: Date | null;
  }>(
    `SELECT id, email, display_name, role, email_verified_at,
            password_hash IS NOT NULL AS has_password, google_sub IS NOT NULL AS google,
            github_id IS NOT NULL AS github, created_at, last_login_at
       FROM users ORDER BY created_at DESC, id LIMIT $1`, [limit]);
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    displayName: r.display_name || (r.email ? r.email.split("@")[0]! : "Administrator"),
    role: r.role,
    emailVerified: !!r.email_verified_at,
    signedUpWith: [
      ...(r.has_password ? ["password" as const] : []),
      ...(r.google ? ["google" as const] : []),
      ...(r.github ? ["github" as const] : []),
    ],
    createdAt: r.created_at.toISOString(),
    lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
    original: r.id === ADMIN_USER_ID,
  }));
}
