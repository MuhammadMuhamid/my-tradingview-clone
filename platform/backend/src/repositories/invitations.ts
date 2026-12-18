/**
 * Invitation codes (OWNER17:INVITE-01, owner mission §8.2, migration 090).
 *
 * With `ALLOW_SIGNUPS=invite` a new account is made only by redeeming one of
 * these with a verified Google sign-in. They are made, listed and revoked by
 * the audited maintenance command (`npm run invitations`,
 * `scripts/invitations.ts`) — an operator's tool, not a product page.
 *
 *  - A code is 20 characters of Crockford base32 (100 random bits), shown as
 *    `XXXXX-XXXXX-XXXXX-XXXXX`. Only its SHA-256 is stored; the code is
 *    printed once, when it is made, and never again.
 *  - It works once. Redeeming it and creating the account it is for happen in
 *    ONE transaction with the invitation row locked (`redeemForGoogle`): of two
 *    people racing with one code exactly one gets an account; the other is
 *    told it was already used, and nothing of theirs is created.
 *  - It never attaches to an account that exists: a Google identity already
 *    on an account, or whose email already has one, is refused and the code
 *    stays unused. Recurring sign-in needs no code (the Google id finds the
 *    account).
 *  - Revoked or expired codes are refused in plain words. Every make, revoke
 *    and redemption appends an `admin_audit` row (never the code).
 */
import { createHash, randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, query } from "../db/pool";
import { appendAdminAudit } from "./adminAudit";
import { createUser, EmailTakenError, normaliseEmail, type UserRow } from "./users";

/** Crockford base32: no I, L, O or U, so a code read aloud or retyped survives. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 20;
/** At most this many per `generate`, so a typo (20000 for 200) cannot flood the table. */
export const MAX_BATCH = 1000;

export type InvitationStatus = "active" | "redeemed" | "revoked" | "expired";

export interface Invitation {
  id: string;
  label: string | null;
  status: InvitationStatus;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  redeemedAt: string | null;
  /** The account it made; null when unredeemed, or when that account was deleted since. */
  redeemedBy: string | null;
}

/** A new code, formatted for a person. */
export function newCode(): string {
  let raw = "";
  for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  return raw.match(/.{5}/g)!.join("-");
}

/**
 * The canonical form of what a person typed — case, spaces and dashes
 * ignored, and O/I/L read as 0/1/1 as Crockford base32 does — or null when it
 * cannot be a code at all.
 */
export function normaliseCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const s = raw.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === CODE_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}

/** What is stored: the SHA-256 of the canonical code. */
export const hashCode = (normalised: string): string =>
  createHash("sha256").update(`ts-invite.${normalised}`).digest("hex");

const STATUS_SQL = `CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed'
  WHEN revoked_at IS NOT NULL THEN 'revoked'
  WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 'expired'
  ELSE 'active' END`;

interface DbInvitation {
  id: string; label: string | null; status: InvitationStatus; created_at: Date; expires_at: Date | null;
  revoked_at: Date | null; redeemed_at: Date | null; redeemed_by: string | null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const toInvitation = (r: DbInvitation): Invitation => ({
  id: r.id, label: r.label, status: r.status, createdAt: r.created_at.toISOString(),
  expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at), redeemedAt: iso(r.redeemed_at), redeemedBy: r.redeemed_by,
});

const SELECT = `SELECT id, label, ${STATUS_SQL} AS status, created_at, expires_at, revoked_at, redeemed_at, redeemed_by
  FROM invitations`;

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * Make `count` codes in one transaction, with one audit row naming their ids.
 * Returns each code in the clear — the only time it exists outside a hash.
 */
export async function generateInvitations(input: {
  count: number; expiresAt?: Date | null; label?: string | null;
}): Promise<{ id: string; code: string }[]> {
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > MAX_BATCH) {
    throw new RangeError(`count must be a whole number from 1 to ${MAX_BATCH}`);
  }
  const label = input.label?.trim() || null;
  if (label !== null && label.length > 80) throw new RangeError("a label is at most 80 characters");
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt && !(expiresAt.getTime() > Date.now())) throw new RangeError("the expiry must be in the future");
  return inTransaction(async (client) => {
    const made: { id: string; code: string }[] = [];
    for (let i = 0; i < input.count; i++) {
      const code = newCode();
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO invitations (code_hash, label, expires_at) VALUES ($1, $2, $3) RETURNING id",
        [hashCode(normaliseCode(code)!), label, expiresAt]);
      made.push({ id: rows[0]!.id, code });
    }
    await appendAdminAudit(null, "auth.invitation.generated", "invitations", {
      via: "server_script", count: made.length, label, expiresAt: iso(expiresAt), ids: made.map((m) => m.id),
    }, client);
    return made;
  });
}

/** By id, or by the code itself (whose hash is looked up); null when there is no such invitation. */
export async function findInvitation(ref: string): Promise<Invitation | null> {
  const trimmed = ref.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    const { rows } = await query<DbInvitation>(`${SELECT} WHERE id = $1`, [trimmed.toLowerCase()]);
    return rows[0] ? toInvitation(rows[0]) : null;
  }
  const code = normaliseCode(trimmed);
  if (!code) return null;
  const { rows } = await query<DbInvitation>(`${SELECT} WHERE code_hash = $1`, [hashCode(code)]);
  return rows[0] ? toInvitation(rows[0]) : null;
}

/** Newest first; `active` only unless `all`. */
export async function listInvitations(opts: { all?: boolean; label?: string | null } = {}): Promise<Invitation[]> {
  const { rows } = await query<DbInvitation>(
    `SELECT * FROM (${SELECT}) i WHERE ($1::boolean OR status = 'active') AND ($2::text IS NULL OR label = $2)
      ORDER BY created_at DESC, id`,
    [opts.all === true, opts.label ?? null]);
  return rows.map(toInvitation);
}

/**
 * Revoke unredeemed invitations — one by id, or every one with a label. A
 * redeemed invitation is left as it is: revoking it would not remove the
 * account it made (that is account deletion). One audit row for the change.
 */
export async function revokeInvitations(target: { id: string } | { label: string }): Promise<{ revoked: string[] }> {
  return inTransaction(async (client) => {
    const { rows } = "id" in target
      ? await client.query<{ id: string }>(
        `UPDATE invitations SET revoked_at = now()
          WHERE id = $1 AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING id`, [target.id])
      : await client.query<{ id: string }>(
        `UPDATE invitations SET revoked_at = now()
          WHERE label = $1 AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING id`, [target.label]);
    const revoked = rows.map((r) => r.id);
    if (revoked.length > 0) {
      await appendAdminAudit(null, "auth.invitation.revoked", "invitations", {
        via: "server_script", count: revoked.length, ...("label" in target ? { label: target.label } : {}), ids: revoked,
      }, client);
    }
    return { revoked };
  });
}

/**
 * What a typed code is, for the sign-in page before it sends the visitor to
 * Google: `invalid` when it cannot be a code, `unknown` when no invitation has
 * it, else its status and id.
 */
export async function checkCode(raw: unknown): Promise<
  { status: "invalid" | "unknown" } | { status: InvitationStatus; id: string }
> {
  const code = normaliseCode(raw);
  if (!code) return { status: "invalid" };
  const { rows } = await query<{ id: string; status: InvitationStatus }>(
    `SELECT id, ${STATUS_SQL} AS status FROM invitations WHERE code_hash = $1`, [hashCode(code)]);
  return rows[0] ? { status: rows[0].status, id: rows[0].id } : { status: "unknown" };
}

export type RedeemResult =
  | { status: "created"; user: UserRow }
  | { status: "unknown" | "redeemed" | "revoked" | "expired" }
  /** The Google identity, or its email, already has an account: nothing was created or used. */
  | { status: "account_exists" };

/**
 * Redeem invitation `invitationId` for a verified Google identity, creating its
 * account — both or neither, in one transaction. The invitation row is locked
 * first, so a second redemption of the same code waits, then finds it used.
 */
export async function redeemForGoogle(invitationId: string, identity: {
  sub: string; email: string; name: string; picture: string | null;
}): Promise<RedeemResult> {
  try {
    return await inTransaction(async (client): Promise<RedeemResult> => {
      const { rows } = await client.query<{ status: InvitationStatus }>(
        `SELECT ${STATUS_SQL} AS status FROM invitations WHERE id = $1 FOR UPDATE`, [invitationId]);
      const status = rows[0]?.status;
      if (!status) return { status: "unknown" };
      if (status !== "active") return { status };
      // Never attach to, or claim, an account that exists (mission §8.2).
      const taken = await client.query(
        "SELECT 1 FROM users WHERE google_sub = $1 OR email = $2 LIMIT 1", [identity.sub, normaliseEmail(identity.email)]);
      if (taken.rowCount) return { status: "account_exists" };
      const user = await createUser({
        email: identity.email, displayName: identity.name || identity.email.split("@")[0]!,
        googleSub: identity.sub, avatarUrl: identity.picture, emailVerified: true,
      }, client);
      const used = await client.query(
        "UPDATE invitations SET redeemed_at = now(), redeemed_by = $2 WHERE id = $1 AND redeemed_at IS NULL",
        [invitationId, user.id]);
      // The row is locked, so this cannot miss; if it ever did, nothing may stay.
      if (used.rowCount !== 1) throw new Error("invitation changed while it was being redeemed");
      await appendAdminAudit(user.id, "auth.invitation.redeemed", `user:${user.id}`,
        { invitationId, via: "google" }, client);
      return { status: "created", user };
    });
  } catch (error) {
    // A simultaneous sign-up took the address or the Google id after the check.
    if (error instanceof EmailTakenError) return { status: "account_exists" };
    throw error;
  }
}
