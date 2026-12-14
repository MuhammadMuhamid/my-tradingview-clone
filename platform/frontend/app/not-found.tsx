"use client";
import Link from "next/link";
import { allNavLinks, linksFor } from "@/lib/navigation";
import { useIsAdmin } from "@/lib/session";

/**
 * A mistyped or stale URL should offer a way on, not a bare 404.
 *
 * Only the destinations this account can open (Fable U-03): a Standard
 * account used to be offered Trading, Research and Operations here, each of
 * which then refused it. While the account is still being read, or could not
 * be read, the administrator's pages are left out — the same rule as the rail
 * and the menu.
 */
export default function NotFound() {
  const admin = useIsAdmin();
  return (
    <div className="ts-app mx-auto flex min-h-[60vh] max-w-lg flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-lg font-semibold text-ink">Page not found</h1>
      <p className="text-sm text-ink-muted">
        That address does not match any page in Trading Scene. It may be mistyped, or the page may have moved.
        Pick where you wanted to go:
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {/* Every destination the navigation has, from the same list the
            header renders — four of them used to be missing here, so a stale
            /journal link dead-ended. */}
        {linksFor(allNavLinks(), admin).map(({ href, label }) => (
          <Link
            key={href}
            href={href}
            className="rounded-md border border-border bg-surface-2 px-3 py-1.5 text-sm text-ink hover:bg-border"
          >
            {label}
          </Link>
        ))}
      </div>
    </div>
  );
}
