"use client";
/**
 * First run: a name, and the coins for a first watchlist.
 *
 * Two short steps and a way to skip either. What it creates is ordinary data
 * — a display name and a watchlist the user can edit or delete like any other.
 */
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { safeNextPath } from "@/lib/safeRedirect";
import { refreshSession, useSession } from "@/lib/session";
import { AuthShell } from "@/components/AuthShell";
import { Button, TextInput } from "@/components/ui";
import { PRODUCT_NAME } from "@/lib/navigation";
import { accountFailure, failedResponse } from "@/lib/accountCopy";
import type { FailureCopy } from "@/lib/errorCopy";
import { ErrorDetails } from "@/components/ErrorDetails";
import { researchApi } from "@/lib/api";

/** Liquid coins a new watchlist commonly starts from (Binance USDT pairs). */
const POPULAR = [
  "BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "DOGE", "AVAX",
  "LINK", "DOT", "NEAR", "LTC", "TRX", "ATOM", "APT", "SUI",
];
/**
 * When Binance does not answer this server (HTTP 451 from a restricted
 * location), a watchlist of Binance pairs would show no prices at all. The
 * same coins are then offered on Coinbase (USD pairs), named as Coinbase —
 * never a silent swap. A coin Coinbase does not list (TRX) is not offered.
 */
const COINBASE_LISTED = new Set(["BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "DOGE", "AVAX", "LINK", "DOT", "NEAR", "LTC", "ATOM", "APT", "SUI"]);
const DEFAULT_PICKS = new Set(["BTC", "ETH", "SOL"]);
type Venue = "binance" | "coinbase";
const onboardingSymbol = (coin: string, venue: Venue): string => venue === "coinbase"
  ? `instrument:v1:COINBASE:spot:${coin}:USD:USD:spot` : `${coin}USDT`;

function Onboarding() {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const session = useSession();
  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState("");
  const [picks, setPicks] = useState<Set<string>>(new Set(DEFAULT_PICKS));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(null);
  // Same reach check the chart uses for its first market (lib/openingSymbol.ts):
  // unknown reach keeps Binance rather than guess.
  const [venue, setVenue] = useState<Venue>("binance");
  useEffect(() => {
    let live = true;
    researchApi.marketDataSource().then((r) => {
      if (live && (r.state === "refused_here" || r.state === "unreachable")) setVenue("coinbase");
    }).catch(() => { /* keep Binance */ });
    return () => { live = false; };
  }, []);
  const offered = venue === "coinbase" ? POPULAR.filter((c) => COINBASE_LISTED.has(c)) : POPULAR;
  const chosen = [...picks].filter((c) => offered.includes(c));

  useEffect(() => {
    if (session?.user && !name) setName(session.user.displayName);
    // Seeded once from the account, then the field is the user's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id]);

  const toggle = (s: string): void => setPicks((cur) => {
    const n = new Set(cur);
    if (n.has(s)) n.delete(s); else n.add(s);
    return n;
  });

  const finish = async (withList: boolean): Promise<void> => {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/auth/onboarding", {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(name.trim() ? { displayName: name.trim() } : {}),
          ...(withList ? { symbols: chosen.map((c) => onboardingSymbol(c, venue)), watchlistName: "My watchlist" } : {}),
        }),
      });
      if (!res.ok) throw await failedResponse(res);
      await refreshSession();
      window.location.href = next;
    } catch (error) {
      setErr(accountFailure(error, "onboarding"));
      setBusy(false);
    }
  };

  return (
    <AuthShell width={520}>
      <div className="mb-5 flex items-center gap-2 text-[12px] text-ink-faint">
        {/* accent-is-meaning: progress through setup, not a selected item. */}
        <span className={`h-1 flex-1 rounded-full ${step >= 1 ? "bg-accent" : "bg-border"}`} />
        {/* accent-is-meaning: progress through setup, not a selected item. */}
        <span className={`h-1 flex-1 rounded-full ${step >= 2 ? "bg-accent" : "bg-border"}`} />
        <span className="ml-1 tabular">Step {step} of 2</span>
      </div>
      {session?.user && !session.user.emailVerified && session.providers.email && (
        <p role="status" className="mb-4 text-[13px] text-ink-muted">
          We sent a verification link to {session.user.email}. You can keep going and verify it later from your profile.
        </p>
      )}

      {step === 1 ? (
        <>
          <h1 className="text-[22px] font-semibold text-ink">Welcome to {PRODUCT_NAME}</h1>
          <p className="mt-1.5 text-[14px] text-ink-muted">What should we call you?</p>
          <label className="mt-6 block text-[13px] text-ink-muted" htmlFor="name">Display name</label>
          {/* The shared 34px field and button, as on every other page. */}
          <TextInput id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus
            className="mt-1.5 block w-full" aria-describedby="name-hint"
            data-help="How your name appears on your profile. You can change it later from your profile." />
          <p id="name-hint" className="mt-1.5 text-[12px] text-ink-faint">
            {name.trim() ? "You can change it later from your profile." : "Enter a name to continue."}
          </p>
          <Button variant="primary" disabled={!name.trim()} onClick={() => setStep(2)}
            className="mt-6 w-full">Continue</Button>
        </>
      ) : (
        <>
          <h1 className="text-[22px] font-semibold text-ink">Start a watchlist</h1>
          <p className="mt-1.5 text-[14px] text-ink-muted">
            Pick the coins you follow. You can change this any time from the chart.
          </p>
          <p className="mt-1 text-[12px] text-ink-faint">
            {venue === "coinbase"
              ? "Prices from Coinbase (USD pairs): Binance does not answer this server."
              : "Prices from Binance (USDT pairs)."}
          </p>
          <div className="mt-5 grid grid-cols-3 gap-2 sm:grid-cols-4">
            {offered.map((s) => {
              const on = picks.has(s);
              return (
                <button key={s} type="button" aria-pressed={on} onClick={() => toggle(s)}
                  className={`h-[34px] rounded-md border text-[13px] font-medium transition-colors ${
                    on ? "border-ink-muted bg-state-active text-ink" : "border-control-border text-ink-muted hover:bg-state-hover"
                  }`}>
                  {s}
                </button>
              );
            })}
          </div>
          {chosen.length === 0 && (
            <p className="mt-4 text-[13px] text-ink-muted">Pick at least one coin, or choose Skip for now.</p>
          )}
          {err && (
            <div role="alert" className="mt-4 text-[13px] text-down">
              <p>Setup isn&apos;t finished. {err.headline}</p>
              <ErrorDetails detail={err.detail} shown={err.headline} />
            </div>
          )}
          <Button variant="primary" disabled={busy || chosen.length === 0} onClick={() => void finish(true)}
            className="mt-6 w-full">
            {busy ? "Setting up…" : `Create watchlist with ${chosen.length} coin${chosen.length === 1 ? "" : "s"}`}
          </Button>
          <div className="mt-4 flex items-center justify-between text-[13px]">
            <button type="button" onClick={() => setStep(1)} className="text-ink-muted hover:text-ink">Back</button>
            <button type="button" disabled={busy} onClick={() => void finish(false)}
              className="text-ink-muted hover:text-ink">Skip for now</button>
          </div>
        </>
      )}
    </AuthShell>
  );
}

export default function OnboardingPage() {
  return (
    <Suspense fallback={null}>
      <Onboarding />
    </Suspense>
  );
}
