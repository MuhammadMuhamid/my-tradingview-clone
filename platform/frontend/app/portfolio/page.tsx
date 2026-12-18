"use client";
/**
 * A member's own packages, now RETIRED for now (owner mission §8.4, X-21): no
 * package can be joined and nothing new is recorded. This page stays only so
 * a member who has money recorded can still see it: what they put in, its
 * recorded value and what was paid out. The server only ever returns the
 * signed-in member's own figures (`GET /api/portfolio`).
 *
 * UX-01 (X-07/X-21) wording kept: bookkeeping, said plainly. Nothing traded
 * for a package (the ledger's trade-recording functions have no callers), so a
 * period with no recorded trading says so. The full page (Mahamid's), with
 * joining, is in Git at the archive ref in docs/PACKAGES.md.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { Card, Empty, ErrorNotice, Loading, Notice, PageHeader, PageShell, StatusBadge } from "@/components/ui";
import { portfolioApi, type Holding, type PortfolioResponse } from "@/lib/api";
import { useSession } from "@/lib/session";

const karachiDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", dateStyle: "medium" });
const lastDay = (endsIso: string) => karachiDay.format(new Date(new Date(endsIso).getTime() - 1));

function usdt(value: string): string {
  const [whole, fraction = ""] = value.replace("-", "").split(".");
  const cents = fraction.replace(/0+$/, "");
  return `${value.startsWith("-") ? "−" : ""}${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${cents ? `.${cents}` : ""} USDT`;
}

/** Realized change since the cohort started, from the ledger's own figures. */
function change(h: Holding): { text: string; className: string } | null {
  const capital = Number(h.capitalIn);
  if (!(capital > 0)) return null;
  const diff = Number(h.value) - capital;
  const pct = (diff / capital) * 100;
  const sign = diff > 0 ? "+" : diff < 0 ? "−" : "";
  return { text: `${sign}${Math.abs(pct).toFixed(2)}%`, className: diff > 0 ? "text-up" : diff < 0 ? "text-down" : "text-ink-muted" };
}

const RETIRED_NOTICE =
  "Packages are retired for now: none can be joined, and nothing new is recorded. The amounts already "
  + "recorded for you are kept, below. No trades were ever placed for members. Ask this installation's operator about a payout.";

const NO_TRADING_RECORDED = "No trading was recorded for this period.";

/*
 * What the ledger does in each state (`cohortRules.nextStatus`, `withdrawable`):
 * deposits are recorded only while a cohort is open; at its start the deposits
 * are fixed and nothing more can be added; at its end it settles — or waits
 * while a recorded trade is still open — and only then can a payout be
 * recorded. A cohort with no deposit at its start is cancelled.
 */
const STATUS_COPY: Record<Holding["status"], string> = {
  open: "Not started yet",
  running: "In its term: deposits are closed, and payouts open when it ends",
  settling: "Term ended: waiting for its recorded open trades to close",
  settled: "Settled: your payout can be arranged",
  cancelled: "Cancelled: no deposit was recorded before it started",
};

const BADGE: Record<Holding["status"], { status: string; label: string }> = {
  open: { status: "pending", label: "Not started" },
  running: { status: "running", label: "In term" },
  settling: { status: "running", label: "Closing" },
  settled: { status: "settled", label: "Settled" },
  cancelled: { status: "cancelled", label: "Cancelled" },
};

function HoldingCard({ h }: { h: Holding }) {
  const delta = change(h);
  const noMoneyYet = Number(h.capitalIn) === 0;
  // With no trade result in the ledger a member's value is exactly their
  // deposit (`valuesOf` splits deposits + recorded results by deposit).
  const untraded = !noMoneyYet && Number(h.value) === Number(h.capitalIn);
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">{h.packageName}</h2>
          <p className="mt-0.5 text-xs text-ink-muted">
            {karachiDay.format(new Date(h.startsAt))} – {lastDay(h.endsAt)} · {STATUS_COPY[h.status]}
          </p>
        </div>
        <StatusBadge status={BADGE[h.status].status} label={BADGE[h.status].label} />
      </div>
      {noMoneyYet ? (
        <p className="px-4 py-3 text-[13px] text-ink-muted">No deposit was recorded for you in this term.</p>
      ) : (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-3 text-[13px] sm:grid-cols-4">
          <div><dt className="text-xs text-ink-muted">You put in</dt><dd className="tabular text-ink">{usdt(h.capitalIn)}</dd></div>
          <div><dt className="text-xs text-ink-muted">{h.status === "settled" ? "Final recorded value" : "Recorded value"}</dt>
            <dd className="tabular text-ink">{usdt(h.value)}</dd></div>
          <div><dt className="text-xs text-ink-muted">Change</dt><dd className={`tabular ${delta?.className ?? "text-ink-muted"}`}>{delta?.text ?? "—"}</dd></div>
          <div><dt className="text-xs text-ink-muted">Paid out to you</dt><dd className="tabular text-ink">{usdt(h.paidOut)}</dd></div>
          {untraded && (h.status === "settled" || h.status === "running" || h.status === "settling") && (
            <p className="col-span-full text-[13px] text-ink-muted">
              {h.status === "settled" ? NO_TRADING_RECORDED : "No trading has been recorded for this period."}
              {" "}Your recorded value is your deposit.
            </p>
          )}
        </dl>
      )}
    </Card>
  );
}

export default function PortfolioPage() {
  const session = useSession();
  const user = session?.user ?? null;
  const [mine, setMine] = useState<PortfolioResponse | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!user) return;
    portfolioApi.mine().then((m) => { setMine(m); setError(null); }, setError);
  }, [user]);

  return (
    <PageShell width="narrow">
      <PageHeader title="My packages"
        description="The amounts this installation's operator recorded for you in a package. Dates are in Pakistan time." />
      <Notice>{RETIRED_NOTICE}</Notice>
      {!session && <Loading>Checking your account…</Loading>}
      {session && !user && <Notice>Sign in to see your packages. <Link href="/login?next=/portfolio" className="underline">Sign in</Link></Notice>}
      {!!error && <ErrorNotice error={String((error as Error).message ?? error)} what="your packages" />}
      {user && !mine && !error && <Loading>Reading your packages…</Loading>}

      {mine && (
        <section aria-label="Your holdings" className="space-y-3">
          <h2 className="text-sm font-semibold text-ink">Your holdings</h2>
          {mine.holdings.length === 0
            ? <Empty>Nothing was recorded for you in a package.</Empty>
            : mine.holdings.map((h) => <HoldingCard key={h.cohortId} h={h} />)}
          {mine.pending.length > 0 && (
            <ul className="space-y-1 text-[13px]">
              {mine.pending.map((p) => (
                <li key={p.membershipId} className="text-ink-muted">
                  {p.packageName}: {p.status === "requested" ? "your request to join was not taken further" : "not approved"}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </PageShell>
  );
}
