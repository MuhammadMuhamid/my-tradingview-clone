"use client";
import Link from "next/link";
import { allNavLinks } from "@/lib/navigation";

/**
 * A mistyped or stale URL should offer a way on, not a bare 404.
 *
 * Every destination (OWNER17:LANE-D): one personal account type, so every
 * account can open each of them and sees its own data there.
 */
export default function NotFound() {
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
        {allNavLinks().map(({ href, label }) => (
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
