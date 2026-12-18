/**
 * AI connection tokens (migration 064, ticket MCP-01).
 *
 * Only the SHA-256 of a token is ever passed in or stored. Every time
 * comparison is the database's `now()`, so one clock decides both when a
 * token was created and whether it has expired. Every read and write is
 * scoped by the owner's id, so one account can never list, rename or revoke
 * another account's connection, even knowing its id.
 */
import { pool, query } from "../db/pool";

export interface AiTokenRow {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  /** `ended`: the account signed out everywhere, changed its password or role since. */
  status: "active" | "expired" | "ended";
}

interface DbRow {
  id: string; name: string; scopes: string[]; created_at: Date; last_used_at: Date | null;
  expires_at: Date; expired: boolean; ended: boolean;
}

const toRow = (r: DbRow): AiTokenRow => ({
  id: r.id, name: r.name, scopes: r.scopes, createdAt: r.created_at.toISOString(),
  lastUsedAt: r.last_used_at ? r.last_used_at.toISOString() : null, expiresAt: r.expires_at.toISOString(),
  status: r.ended ? "ended" : r.expired ? "expired" : "active",
});

const COLUMNS = `t.id, t.name, t.scopes, t.created_at, t.last_used_at, t.expires_at,
  t.expires_at <= now() AS expired, t.session_version <> u.session_version AS ended`;

/** The account's connections that have not been revoked, newest first. */
export async function listTokens(userId: string): Promise<AiTokenRow[]> {
  const { rows } = await query<DbRow>(
    `SELECT ${COLUMNS} FROM ai_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.user_id = $1 AND t.revoked_at IS NULL ORDER BY t.created_at DESC`, [userId]);
  return rows.map(toRow);
}

/**
 * OWNER17:CMP-08: AI connections and enrolled computers are capped separately
 * (each per account): a computer's key never uses up an AI connection's place,
 * nor the reverse. `computers` picks which kind is counted.
 */
const KIND_SQL = "('compute:device' = ANY(t.scopes)) = $2::boolean";

/** How many connections (or, with `computers`, enrolled computers) still work, for the per-account cap. */
export async function countActiveTokens(userId: string, computers = false): Promise<number> {
  const { rows } = await query<{ n: string }>(
    `SELECT count(*) AS n FROM ai_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.user_id = $1 AND t.revoked_at IS NULL AND t.expires_at > now()
        AND t.session_version = u.session_version AND ${KIND_SQL}`, [userId, computers]);
  return Number(rows[0]?.n ?? 0);
}

/**
 * A new connection bound to the account's CURRENT session version (read in
 * the same statement). Null when the account does not exist; `"full"` when it
 * already has `maxActive` working connections of the same kind (AI
 * connections, or enrolled computers: CMP-08).
 *
 * The count and the insert are one transaction behind a lock on the account
 * row, so parallel creates queue and each sees the ones before it: the cap
 * cannot be overshot by racing requests (MCP review F3). NO KEY UPDATE does
 * not block foreign-key checks from other tables' inserts for this account.
 */
export async function createToken(userId: string, input: {
  name: string; tokenHash: string; scopes: readonly string[]; ttlMs: number; maxActive: number;
}): Promise<AiTokenRow | null | "full"> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const account = await client.query("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
    if (!account.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const active = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM ai_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.user_id = $1 AND t.revoked_at IS NULL AND t.expires_at > now()
          AND t.session_version = u.session_version AND ${KIND_SQL}`,
      [userId, input.scopes.includes("compute:device")]);
    if (Number(active.rows[0]?.n ?? 0) >= input.maxActive) {
      await client.query("ROLLBACK");
      return "full";
    }
    const { rows } = await client.query<DbRow>(
      `WITH t AS (
         INSERT INTO ai_tokens (user_id, name, token_hash, scopes, session_version, expires_at)
         SELECT id, $2, $3, $4::text[], session_version, now() + make_interval(secs => $5::double precision / 1000)
           FROM users WHERE id = $1
         RETURNING *)
       SELECT t.id, t.name, t.scopes, t.created_at, t.last_used_at, t.expires_at,
              false AS expired, false AS ended FROM t`,
      [userId, input.name, input.tokenHash, [...input.scopes], input.ttlMs]);
    await client.query("COMMIT");
    return rows[0] ? toRow(rows[0]) : null;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function renameToken(userId: string, id: string, name: string): Promise<boolean> {
  const res = await query(
    "UPDATE ai_tokens SET name = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [id, userId, name]);
  return (res.rowCount ?? 0) > 0;
}

/** Revoke: the very next request with this token is refused. */
export async function revokeToken(userId: string, id: string): Promise<boolean> {
  const res = await query(
    "UPDATE ai_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [id, userId]);
  return (res.rowCount ?? 0) > 0;
}

export interface ActiveToken {
  id: string;
  userId: string;
  name: string;
  scopes: string[];
  expiresAt: string;
  /** The account's role right now (not when the token was made). */
  role: "admin" | "user";
  sessionVersion: number;
}

/**
 * The token this hash names, if it works right now: not revoked, not expired,
 * and created under the account's current session version. Read on EVERY
 * request (no cache), so a revocation applies to the next one. Records use,
 * at most once a minute, in the same statement.
 */
export async function findActiveToken(tokenHash: string): Promise<ActiveToken | null> {
  const { rows } = await query<{
    id: string; user_id: string; name: string; scopes: string[]; expires_at: Date;
    role: "admin" | "user"; session_version: number;
  }>(
    `WITH hit AS (
       SELECT t.id, t.user_id, t.name, t.scopes, t.expires_at, u.role, u.session_version
         FROM ai_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now()
          AND t.session_version = u.session_version),
     touched AS (
       UPDATE ai_tokens SET last_used_at = now()
        WHERE id = (SELECT id FROM hit)
          AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute'))
     SELECT * FROM hit`, [tokenHash]);
  const r = rows[0];
  return r ? {
    id: r.id, userId: r.user_id, name: r.name, scopes: r.scopes, expiresAt: r.expires_at.toISOString(),
    role: r.role, sessionVersion: r.session_version,
  } : null;
}

/**
 * Hold shared locks through the caller's write transaction. The account comes
 * first, matching account deletion (which cascades to these tokens).
 * Row updates (revoke, scope changes, session bumps) serialize with these
 * locks. The clock is checked separately, after any wait to acquire a lock.
 */
export async function lockWritePrincipal(
  sql: typeof query, userId: string, tokenId: string, sessionVersion: number,
): Promise<string[] | null> {
  const account = await sql(
    "SELECT id FROM users WHERE id = $1 AND session_version = $2 FOR SHARE",
    [userId, sessionVersion]);
  if (!account.rows[0]) return null;
  const token = await sql(
    `SELECT id FROM ai_tokens
     WHERE id = $1 AND user_id = $2 AND session_version = $3 AND revoked_at IS NULL
     FOR SHARE`, [tokenId, userId, sessionVersion]);
  if (!token.rows[0]) return null;
  return liveWriteScopes(sql, userId, tokenId, sessionVersion);
}

/** Re-read the locked principal at the write boundary, including wall-clock expiry. */
export async function liveWriteScopes(
  sql: typeof query, userId: string, tokenId: string, sessionVersion: number,
): Promise<string[] | null> {
  const { rows } = await sql<{ scopes: string[] }>(
    `SELECT t.scopes FROM ai_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.id = $1 AND u.id = $2 AND t.session_version = $3 AND u.session_version = $3
       AND t.revoked_at IS NULL AND t.expires_at > clock_timestamp()`,
    [tokenId, userId, sessionVersion]);
  return rows[0]?.scopes ?? null;
}
