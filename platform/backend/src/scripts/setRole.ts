/**
 * Make an existing account an administrator, or an ordinary user again.
 * The audited maintenance command for whoever holds the server; the Members
 * page that also did this is retired (owner mission §8.2/§8.4).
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
import { closePool } from "../db/pool";
import { changeRole, type ChangeRoleResult } from "../repositories/roles";
import { normaliseEmail, type UserRole } from "../repositories/users";

export type SetRoleResult = ChangeRoleResult;

/** `{ email, role }` from the command line, or null when the arguments are not exactly an email and a role. */
export function argsOf(argv: readonly string[]): { email: string; role: UserRole } | null {
  const args = argv.filter((a) => a !== "--");
  if (args.length !== 2) return null;
  const [email, role] = args as [string, string];
  if (!email.includes("@") || (role !== "admin" && role !== "user")) return null;
  return { email: normaliseEmail(email), role };
}

export function setRole(email: string, role: UserRole): Promise<SetRoleResult> {
  return changeRole({ email }, role, { actor: null, via: "server_script" });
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
