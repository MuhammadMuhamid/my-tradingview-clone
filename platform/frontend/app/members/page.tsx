"use client";
/**
 * Members: RETIRED (owner mission §8.2/§8.4, 2026-12-18).
 *
 * The page listed every account and promoted or demoted administrators. An old
 * link or bookmark lands on this plain notice; the server answers 410
 * `members_retired`. Roles change through the audited maintenance command
 * (`npm run set-role`, backend `src/scripts/setRole.ts`). The full page
 * (Mahamid's) is in Git at the archive ref in docs/PACKAGES.md.
 */
import Link from "next/link";
import { Notice, PageHeader, PageShell } from "@/components/ui";

const MEMBERS_RETIRED_NOTICE =
  "The Members page is retired. Accounts and their roles are unchanged; whoever runs the server changes a role "
  + "with its maintenance command.";

export default function MembersPage() {
  return (
    <PageShell width="narrow">
      <PageHeader title="Members" />
      <Notice>{MEMBERS_RETIRED_NOTICE}</Notice>
      <p className="text-[13px] text-ink-muted">
        <Link href="/profile" className="underline">Go to your profile</Link>
      </p>
    </PageShell>
  );
}
