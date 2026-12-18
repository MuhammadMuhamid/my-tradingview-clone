"use client";
/**
 * A page every signed-in account uses for its OWN data (Trading, Journal, Bot,
 * Operations' personal view). OWNER17:LANE-D: one personal account type — no
 * page is "the administrator's" any more (the old `AdminOnlyPage` refusal and
 * its notice are gone), so the only thing this decides is whether the account
 * is KNOWN yet.
 *
 * Three states, from `useSessionRole`:
 *  - still being read ("unknown"): the page is not mounted, so none of its
 *    reads or effects run and nothing flashes; it says it is checking;
 *  - could not be read ("unreadable"): it says what happened and offers the
 *    two ways forward, Retry (the read again) or, when the server answered that
 *    nobody is signed in, Sign in. An unknown account is never shown a page;
 *  - known: the page. An account holding the OPERATOR capability (inventory
 *    §3, `role = 'admin'`) gets `operator` instead when the page passes one —
 *    Operations' installation-wide view (global halt, risk limits, runner).
 */
import Link from "next/link";
import type { ReactNode } from "react";
import { Button, Loading, Notice, PageHeader, PageShell } from "@/components/ui";
import { refreshSession, useSession, useSessionRole } from "@/lib/session";

export const SESSION_UNREADABLE_NOTICE =
  "Your account could not be checked — the server did not answer. Nothing on this page is "
  + "offered until it can be.";

export const SESSION_SIGNED_OUT_NOTICE =
  "You are not signed in, or your session has ended. Sign in again to use this page.";

export function AccountPage({ title, width, children, operator }: {
  /** The page's own title, so the reader still knows where the URL led. */
  title: string;
  width?: "wide" | "narrow";
  /** The page, as every account has it: the account's own data. */
  children: ReactNode;
  /**
   * The same page with the installation-wide controls, for an account holding
   * the operator capability (an instance without accounts is the operator).
   * Omitted: the operator gets `children` like every account.
   */
  operator?: ReactNode;
}) {
  const session = useSession();
  const role = useSessionRole();

  if (role === "unknown") {
    return (
      <PageShell width={width}>
        <PageHeader title={title} />
        <Loading>Checking your account…</Loading>
      </PageShell>
    );
  }

  if (role === "unreadable") {
    // The server answered "nobody is signed in": the way forward is sign-in,
    // not a retry of a read that will say the same thing.
    const signedOut = session !== null && !session.readFailed;
    return (
      <PageShell width={width}>
        <PageHeader title={title} />
        <Notice tone="warn" role="alert">
          {signedOut ? SESSION_SIGNED_OUT_NOTICE : SESSION_UNREADABLE_NOTICE}
        </Notice>
        <div className="flex flex-wrap gap-2">
          {signedOut ? (
            <Link href={`/login?next=${encodeURIComponent(typeof window === "undefined" ? "/" : window.location.pathname)}`}><Button variant="primary">Sign in</Button></Link>
          ) : (
            <Button variant="primary" onClick={() => void refreshSession()}>Retry</Button>
          )}
          <Link href="/chart"><Button>Open the chart</Button></Link>
        </div>
      </PageShell>
    );
  }

  if (role === "admin" && operator !== undefined) return <>{operator}</>;
  return <>{children}</>;
}
