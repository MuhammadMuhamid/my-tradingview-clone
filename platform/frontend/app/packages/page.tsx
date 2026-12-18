"use client";
/**
 * Packages: RETIRED for now (owner mission §8.4, X-21; 2026-12-18).
 *
 * The owner may want pooled investing later, not today, so an old link or
 * bookmark lands on this plain notice instead of the administrator's package
 * page. The server refuses every route that would record something new (410
 * `packages_retired`); records already kept are unchanged. The full page
 * (Mahamid's) is in Git at the archive ref in docs/PACKAGES.md.
 */
import Link from "next/link";
import { Notice, PageHeader, PageShell } from "@/components/ui";

const PACKAGES_RETIRED_NOTICE =
  "Packages are retired for now. Nothing new can be recorded: no packages, members, deposits or new terms. "
  + "Records already kept are unchanged.";

export default function PackagesPage() {
  return (
    <PageShell width="narrow">
      <PageHeader title="Packages" />
      <Notice>{PACKAGES_RETIRED_NOTICE}</Notice>
      <p className="text-[13px] text-ink-muted">
        <Link href="/trading" className="underline">Go to Trading</Link>
      </p>
    </PageShell>
  );
}
