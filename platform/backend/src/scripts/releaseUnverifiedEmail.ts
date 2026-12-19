/**
 * Free an email address held by a registration whose owner never verified it
 * (owner decision 2026-12-20, item 9: no account is ever joined or reclaimed by
 * matching an email at sign-in, so the person who really owns the address
 * needs an operator to release it when someone else registered it first).
 *
 *   local:    cd platform/backend && npm run release-unverified-email -- <email>
 *   deployed: docker exec -i <backend> node dist/scripts/releaseUnverifiedEmail.js <email>
 *
 * It refuses unless the account's email was NEVER verified, it has no linked
 * Google/GitHub identity, two-factor is off and it is not the installation
 * owner's account — i.e. nobody has ever proven they own it. It then deletes
 * the account through the ordinary account-deletion path (`deleteAccount`:
 * the same trading blockers, automation stop and Bot retirement, refusing while
 * anything is open), and appends an `admin_audit` row
 * `auth.unverified_email.released` with actor NULL. After it, the address can
 * be registered or used to sign in by its real owner. Prints no secret.
 */
import { closePool } from "../db/pool";
import { appendAdminAudit } from "../repositories/adminAudit";
import { deleteAccount, isUndeletable } from "../repositories/accountDeletion";
import { getUserByEmail, type UserRow } from "../repositories/users";

/** Why an account may NOT be released (null = it may: nobody ever proved they own the address). */
export function releaseRefusal(account: Pick<UserRow, "id" | "emailVerified" | "googleLinked" | "githubLinked" | "twoFactorEnabled" | "role">): string | null {
  if (isUndeletable(account.id) || account.role === "admin") return "the installation owner's account is never released";
  if (account.emailVerified) return "its email is verified: its owner signs in and links or deletes it themselves";
  if (account.googleLinked || account.githubLinked) return "it has a linked sign-in identity";
  if (account.twoFactorEnabled) return "it has two-factor sign-in on";
  return null;
}

/** The email named on the command line, or null when the arguments are not exactly one address. */
export function emailOf(argv: readonly string[]): string | null {
  const args = argv.filter((a) => a !== "--");
  return args.length === 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args[0]!) ? args[0]! : null;
}

async function main(): Promise<number> {
  const email = emailOf(process.argv.slice(2));
  if (!email) { console.error("usage: npm run release-unverified-email -- <email>"); return 2; }
  const account = await getUserByEmail(email);
  if (!account) { console.error("no account holds that address"); return 1; }
  const refusal = releaseRefusal(account);
  if (refusal) { console.error(`not released: ${refusal}`); return 1; }
  const outcome = await deleteAccount(account.id);
  if (outcome !== "deleted") { console.error(`not released: account deletion answered "${outcome}" (nothing else changed)`); return 1; }
  await appendAdminAudit(null, "auth.unverified_email.released", `user:${account.id}`, { by: "server_script" });
  console.log(`released: the unverified registration ${account.id} was deleted; the address can now be registered by its owner.`);
  return 0;
}

if (require.main === module) {
  main()
    .then(async (code) => { await closePool(); process.exit(code); })
    .catch(async (error: Error) => {
      console.error(`release failed: ${error.message}`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
