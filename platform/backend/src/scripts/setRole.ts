/**
 * Make an existing account an administrator, or an ordinary user again.
 * There is deliberately no way to do this from the app: whoever runs this
 * already holds the database.
 *
 *   local:    cd platform/backend && npm run set-role -- <email> <admin|user>
 *   deployed: docker exec -i <backend> node dist/scripts/setRole.js <email> <admin|user>
 *
 * A promoted administrator keeps the password they signed up with; only the
 * original administrator's password lives on the server (ADMIN_PASSWORD_HASH).
 * The original administrator cannot be demoted here.
 *
 * In one transaction it changes the role, bumps the session version (every
 * session of the account ends, so the new role applies from the next sign-in),
 * deletes the account's step-up grants and appends an `admin_audit` row
 * `auth.role.changed` with actor NULL. A running server may keep its cached
 * view of the account for up to 15 seconds (`security/requestUser.ts`).
 */
import { closePool, pool } from "../db/pool";
import { appendAdminAudit } from "../repositories/adminAudit";
import { ADMIN_USER_ID, normaliseEmail, type UserRole } from "../repositories/users";

export type SetRoleResult =
  | { status: "not_found" }
  | { status: "original_admin" }
  | { status: "unchanged"; userId: string }
  | { status: "changed"; userId: string; from: UserRole; sessionVersion: number };

/** `{ email, role }` from the command line, or null when the arguments are not exactly an email and a role. */
export function argsOf(argv: readonly string[]): { email: string; role: UserRole } | null {
  const args = argv.filter((a) => a !== "--");
  if (args.length !== 2) return null;
  const [email, role] = args as [string, string];
  if (!email.includes("@") || (role !== "admin" && role !== "user")) return null;
  return { email: normaliseEmail(email), role };
}

export async function setRole(email: string, role: UserRole): Promise<SetRoleResult> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string; role: UserRole }>(
      "SELECT id, role FROM users WHERE email = $1 FOR UPDATE", [normaliseEmail(email)]);
    const row = rows[0];
    if (!row) { await client.query("ROLLBACK"); return { status: "not_found" }; }
    if (row.id === ADMIN_USER_ID) { await client.query("ROLLBACK"); return { status: "original_admin" }; }
    if (row.role === role) { await client.query("ROLLBACK"); return { status: "unchanged", userId: row.id }; }
    const updated = await client.query<{ session_version: number }>(
      `UPDATE users SET role = $2, session_version = session_version + 1
        WHERE id = $1 RETURNING session_version`, [row.id, role]);
    await client.query("DELETE FROM step_up_grants WHERE user_id = $1", [row.id]);
    await appendAdminAudit(null, "auth.role.changed", `user:${row.id}`,
      { from: row.role, to: role, by: "server_script" }, client);
    await client.query("COMMIT");
    return { status: "changed", userId: row.id, from: row.role, sessionVersion: updated.rows[0]!.session_version };
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}

async function main(): Promise<number> {
  const args = argsOf(process.argv.slice(2));
  if (!args) {
    console.error("usage: npm run set-role -- <email> <admin|user>");
    return 2;
  }
  const result = await setRole(args.email, args.role);
  switch (result.status) {
    case "not_found":
      console.error(`no account with email ${args.email}; they must sign up first`);
      return 1;
    case "original_admin":
      console.error("that is the original administrator, whose role cannot change");
      return 1;
    case "unchanged":
      console.log(`${args.email} is already ${args.role} (${result.userId})`);
      return 0;
    case "changed":
      console.log(`${args.email} (${result.userId}): ${result.from} -> ${args.role}; signed out everywhere, sign in again.`);
      return 0;
  }
}

if (require.main === module) {
  main()
    .then(async (code) => { await closePool(); process.exit(code); })
    .catch(async (error: Error) => {
      console.error(`set-role failed: ${error.message}`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
