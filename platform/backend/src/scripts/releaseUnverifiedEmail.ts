/**
 * Free an email address held by a registration whose owner never verified it
 * (owner decision 2026-12-20, item 9: no account is ever joined or reclaimed by
 * matching an email at sign-in, so the person who really owns the address
 * needs an operator to release it when someone else registered it first).
 *
 *   local:    cd platform/backend && npm run release-unverified-email -- <email> [--yes]
 *   deployed: docker exec -i <backend> node dist/scripts/releaseUnverifiedEmail.js <email> [--yes]
 *
 * Without --yes it only shows what the account holds (created, last sign-in,
 * its watchlists, scripts, backtests, alerts) and changes nothing.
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
import { closePool, query } from "../db/pool";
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

/**
 * The email named on the command line and whether the operator confirmed with
 * `--yes` (review M1: where mail is not configured every password account is
 * unverified, so the command shows what the account holds and does nothing
 * without an explicit confirmation).
 */
export function argsOf(argv: readonly string[]): { email: string; yes: boolean } | null {
  const args = argv.filter((a) => a !== "--");
  const yes = args.includes("--yes");
  const rest = args.filter((a) => a !== "--yes");
  return rest.length === 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rest[0]!) ? { email: rest[0]!, yes } : null;
}

/** What the account holds, so the operator sees a real user's data before deleting it. */
export async function activityOf(userId: string): Promise<string> {
  const { rows } = await query<Record<string, string | null>>(
    `SELECT u.created_at::text AS created,
            (SELECT max(at)::text FROM login_events WHERE user_id = u.id) AS last_sign_in,
            (SELECT count(*)::text FROM watchlists WHERE user_id = u.id) AS watchlists,
            (SELECT count(*)::text FROM pine_scripts WHERE user_id = u.id) AS scripts,
            (SELECT count(*)::text FROM backtests WHERE owner_user_id = u.id) AS backtests,
            (SELECT count(*)::text FROM ma_alerts WHERE user_id = u.id) AS alerts
       FROM users u WHERE u.id = $1`, [userId]);
  const r = rows[0] ?? {};
  return `created ${r.created ?? "?"}; last sign-in ${r.last_sign_in ?? "never"}; watchlists ${r.watchlists}, `
    + `scripts ${r.scripts}, backtests ${r.backtests}, alerts ${r.alerts}`;
}

async function main(): Promise<number> {
  const parsed = argsOf(process.argv.slice(2));
  if (!parsed) { console.error("usage: npm run release-unverified-email -- <email> [--yes]"); return 2; }
  const account = await getUserByEmail(parsed.email);
  if (!account) { console.error("no account holds that address"); return 1; }
  const refusal = releaseRefusal(account);
  if (refusal) { console.error(`not released: ${refusal}`); return 1; }
  console.log(`account ${account.id}: ${await activityOf(account.id)}`);
  if (!parsed.yes) {
    console.log("Nothing changed. If this registration is not the address owner's, run again with --yes to delete it.");
    return 0;
  }
  // Review L1: read again right before deleting, so a verification/link/2FA that just happened is honoured.
  const again = await getUserByEmail(parsed.email);
  const stillRefusal = !again || again.id !== account.id ? "the account changed" : releaseRefusal(again);
  if (stillRefusal) { console.error(`not released: ${stillRefusal}`); return 1; }
  const outcome = await deleteAccount(account.id);
  if (outcome !== "deleted") { console.error(`not released: account deletion answered "${outcome}" (nothing else changed)`); return 1; }
  try {
    await appendAdminAudit(null, "auth.unverified_email.released", `user:${account.id}`, { by: "server_script" });
  } catch (error) {
    // Review L2: the deletion is done; say loudly that its audit row is missing.
    console.error(`WARNING: deleted, but the audit row could not be written (${(error as Error).message}); record this release manually.`);
  }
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
