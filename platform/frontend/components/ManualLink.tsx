"use client";
/**
 * A link in the Manual. OWNER17:LANE-D: one personal account type, so every
 * destination the Manual names is a page every account can open (the old
 * "(administrator)" mark for destinations an ordinary account could not open
 * is gone with the split). Kept as the Manual's one link style.
 */
import Link from "next/link";
import type { ReactNode } from "react";

export function ManualLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="text-accent underline-offset-2 hover:underline">
      {children}
    </Link>
  );
}
