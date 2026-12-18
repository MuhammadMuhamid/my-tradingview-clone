/**
 * Invitation codes for invite-only Google onboarding (OWNER17:INVITE-01,
 * owner mission §8.2) — the audited maintenance command for whoever holds the
 * server, like `set-role`. There is no page for this, on purpose.
 *
 *   local:    cd platform/backend && npm run invitations -- <command>
 *   deployed: docker exec -i <backend> node dist/scripts/invitations.js <command>
 *
 *   generate [count] [--expires-days N] [--label NAME]
 *            Make 1 (default) to 1000 single-use codes and print them ONCE.
 *            Only their hashes are stored: copy them now, they cannot be shown again.
 *   list [--all] [--label NAME]
 *            Unused codes (every code with --all): id, label, status, dates.
 *   status <code | id>
 *   revoke <code | id> | revoke --label NAME
 *            Withdraw unused codes. A used code's account is not affected.
 *
 * Codes work only with ALLOW_SIGNUPS=invite and Google sign-in configured.
 * Every generate and revoke appends an `admin_audit` row (ids, never codes).
 */
import { closePool } from "../db/pool";
import * as invitations from "../repositories/invitations";

export type Command =
  | { kind: "generate"; count: number; expiresDays: number | null; label: string | null }
  | { kind: "list"; all: boolean; label: string | null }
  | { kind: "status"; ref: string }
  | { kind: "revoke"; ref: string | null; label: string | null };

export const USAGE = `usage: npm run invitations -- generate [count] [--expires-days N] [--label NAME]
       npm run invitations -- list [--all] [--label NAME]
       npm run invitations -- status <code|id>
       npm run invitations -- revoke <code|id>   |   revoke --label NAME`;

/** The command line as a command, or null when it is not one. */
export function parseArgs(argv: readonly string[]): Command | null {
  const args = argv.filter((a) => a !== "--");
  const [verb, ...rest] = args;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--all") flags.set("all", true);
    else if (a === "--label" || a === "--expires-days") {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) return null;
      flags.set(a.slice(2), value);
    } else if (a.startsWith("--")) return null;
    else positional.push(a);
  }
  const label = typeof flags.get("label") === "string" ? (flags.get("label") as string).trim() || null : null;
  switch (verb) {
    case "generate": {
      if (positional.length > 1 || flags.has("all")) return null;
      const count = positional.length ? Number(positional[0]) : 1;
      if (!Number.isInteger(count) || count < 1 || count > invitations.MAX_BATCH) return null;
      const days = flags.get("expires-days");
      const expiresDays = typeof days === "string" ? Number(days) : null;
      if (expiresDays !== null && !(Number.isFinite(expiresDays) && expiresDays > 0 && expiresDays <= 3650)) return null;
      return { kind: "generate", count, expiresDays, label };
    }
    case "list":
      return positional.length || flags.has("expires-days") ? null : { kind: "list", all: flags.has("all"), label };
    case "status":
      return positional.length === 1 && flags.size === 0 ? { kind: "status", ref: positional[0]! } : null;
    case "revoke":
      if (flags.has("all") || flags.has("expires-days")) return null;
      if (label && positional.length === 0) return { kind: "revoke", ref: null, label };
      if (!label && positional.length === 1) return { kind: "revoke", ref: positional[0]!, label: null };
      return null;
    default:
      return null;
  }
}

const line = (i: invitations.Invitation): string => [
  i.id, i.status.padEnd(8), i.label ?? "-", `made ${i.createdAt}`,
  i.expiresAt ? `expires ${i.expiresAt}` : "no expiry",
  ...(i.redeemedAt ? [`used ${i.redeemedAt} by ${i.redeemedBy ?? "(account since deleted)"}`] : []),
  ...(i.revokedAt ? [`revoked ${i.revokedAt}`] : []),
].join("  ");

/** Runs one command, writing to `out`/`err`; the exit code. */
export async function run(
  command: Command, out: (s: string) => void = console.log, err: (s: string) => void = console.error,
): Promise<number> {
  switch (command.kind) {
    case "generate": {
      const expiresAt = command.expiresDays === null ? null : new Date(Date.now() + command.expiresDays * 86_400_000);
      const made = await invitations.generateInvitations({ count: command.count, expiresAt, label: command.label });
      err(`${made.length} invitation code(s)${command.label ? ` labelled "${command.label}"` : ""}, `
        + `${expiresAt ? `expiring ${expiresAt.toISOString()}` : "with no expiry"}. Each works once. `
        + "They are printed only now: copy them somewhere safe.");
      for (const m of made) out(m.code);
      return 0;
    }
    case "list": {
      const rows = await invitations.listInvitations({ all: command.all, label: command.label });
      for (const r of rows) out(line(r));
      err(`${rows.length} ${command.all ? "invitation(s)" : "unused invitation(s)"}${command.label ? ` labelled "${command.label}"` : ""}.`);
      return 0;
    }
    case "status": {
      const found = await invitations.findInvitation(command.ref);
      if (!found) { err("no such invitation"); return 1; }
      out(line(found));
      return 0;
    }
    case "revoke": {
      if (command.label) {
        const { revoked } = await invitations.revokeInvitations({ label: command.label });
        err(`${revoked.length} unused invitation(s) labelled "${command.label}" revoked.`);
        return 0;
      }
      const found = await invitations.findInvitation(command.ref!);
      if (!found) { err("no such invitation"); return 1; }
      if (found.status === "redeemed") {
        err(`already used by ${found.redeemedBy ?? "an account since deleted"}; revoking would not remove that account.`);
        return 1;
      }
      if (found.status === "revoked") { err("already revoked"); return 0; }
      const { revoked } = await invitations.revokeInvitations({ id: found.id });
      err(revoked.length ? `revoked ${found.id}` : `${found.id} changed meanwhile; check its status`);
      return revoked.length ? 0 : 1;
    }
  }
}

async function main(): Promise<number> {
  const command = parseArgs(process.argv.slice(2));
  if (!command) { console.error(USAGE); return 2; }
  return run(command);
}

if (require.main === module) {
  main()
    .then(async (code) => { await closePool(); process.exit(code); })
    .catch(async (error: Error) => {
      console.error(`invitations failed: ${error.message}`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
