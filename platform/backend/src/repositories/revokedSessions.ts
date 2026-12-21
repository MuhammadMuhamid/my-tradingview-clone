/**
 * R25 security audit F-PLAT-4: per-browser sign-out (migration 100).
 *
 * `revokeSession` records one sign-in's session id; the session gate refuses a
 * token carrying it (`security/requestUser.ts` loads the account's live
 * revocations with the account, inside the same short cache).
 */
import { query } from "../db/pool";
import { SESSION_TTL_MS } from "../security/session";

export async function revokeSession(sessionId: string, userId: string, now = Date.now()): Promise<void> {
  await query(
    `INSERT INTO revoked_sessions (session_id, user_id, revoked_at, expires_at)
     VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0))
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, userId, now, now + SESSION_TTL_MS],
  );
  // Rows past their lifetime can never match a verifying token any more.
  await query("DELETE FROM revoked_sessions WHERE user_id = $1 AND expires_at < now()", [userId]);
}

/** The account's revoked session ids that a token could still carry. */
export async function liveRevokedSessionIds(userId: string): Promise<string[]> {
  const { rows } = await query<{ session_id: string }>(
    "SELECT session_id FROM revoked_sessions WHERE user_id = $1 AND expires_at >= now()", [userId]);
  return rows.map((r) => r.session_id);
}
