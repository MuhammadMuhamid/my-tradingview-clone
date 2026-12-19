"use client";
/**
 * Sign in, and create an account — one screen, as TradingView has it.
 *
 * Google first when the instance offers it, then email. `?mode=signup` (and
 * `/signup`) opens on account creation. The admin's original username still
 * works in the email field.
 *
 * OWNER17:INVITE-01: on an invite-only installation (`providers.invitations`)
 * a new visitor enters their invitation code, then continues with Google; the
 * account is made when Google confirms who they are. Later sign-ins are
 * Google alone, no code.
 */
import { Suspense, useState, useRef } from "react";
import { OneTimeCodeInput } from "@/components/OneTimeCodeInput";
import { useSearchParams } from "next/navigation";
import { safeNextPath } from "@/lib/safeRedirect";
import { useSession } from "@/lib/session";
import { accountFailure, failedResponse } from "@/lib/accountCopy";
import { said, type FailureCopy } from "@/lib/errorCopy";
import { ErrorDetails } from "@/components/ErrorDetails";
import { stashBeforeSignIn } from "@/lib/accountStorage";
import {
  AUTH_FIELD, AuthShell, GithubMark, GoogleMark, PRIMARY_BUTTON, SECONDARY_BUTTON,
} from "@/components/AuthShell";

/** What a failed Google round trip says, by the code the backend sends back. */
const ERRORS: Record<string, string> = {
  google_cancelled: "Google sign-in was cancelled.",
  google_expired: "That sign-in took too long or was opened in another browser. Try again.",
  google_failed: "Google could not confirm who you are. Try again.",
  google_unavailable: "Google is not reachable right now. Try again in a moment.",
  google_disabled: "Google sign-in is not available here.",
  google_in_use: "That Google account is already linked to another account.",
  google_link_admin: "Sign in with the administrator's username and password, then link Google from your profile.",
  google_link_unverified: "Your email isn't verified, and that Google account uses a different address. Verify your email first, or link a Google account that uses the same address as your account.",
  github_cancelled: "GitHub sign-in was cancelled.",
  github_expired: "That sign-in took too long or was opened in another browser. Try again.",
  github_failed: "GitHub could not confirm who you are. Your GitHub account needs a verified primary email.",
  github_unavailable: "GitHub is not reachable right now. Try again in a moment.",
  github_disabled: "GitHub sign-in is not available here.",
  github_in_use: "That GitHub account is already linked to another account.",
  github_link_admin: "Sign in with the administrator's username and password, then link GitHub from your profile.",
  github_link_unverified: "Your email isn't verified, and that GitHub account uses a different address. Verify your email first, or link a GitHub account that uses the same address as your account.",
  google_already_linked: "Your account is already linked to a different Google account, so this one wasn't linked.",
  github_already_linked: "Your account is already linked to a different GitHub account, so this one wasn't linked.",
  google_reauth_required: "Your account has no password, so first sign in again with the provider already linked to it, then link Google within 10 minutes.",
  github_reauth_required: "Your account has no password, so first sign in again with the provider already linked to it, then link GitHub within 10 minutes.",
  signups_closed: "New accounts are not being accepted right now.",
  // OWNER17:INVITE-01: what an invitation round trip can come back with.
  invite_required: "New accounts need an invitation code. Select I have an invitation code, then continue with Google.",
  invite_redeemed: "That invitation code has already been used. Each code works once.",
  invite_revoked: "That invitation code was withdrawn and no longer works.",
  invite_expired: "That invitation code has expired.",
  invite_unknown: "That invitation code wasn't found. Check it was typed exactly as you were given it.",
  invite_account_exists: "That Google account, or its email address, already has a Trading Scene account, so your invitation code was not used. Sign in to that account the way you usually do; to use this Google account with it, link Google from your Profile once you're signed in.",
  // Owner decision 9 (was REVIEW-O17-INVITE-01 H1, invite-only): no installation joins a Google/GitHub
  // identity to an existing account by its email; the owner links it from Profile. There is no
  // password reset by email, so "ask this installation's operator" is the only recovery to offer.
  google_link_from_profile: "An account with this email already exists, and this Google account isn't linked to it. Sign in the way you usually do, then link Google from your Profile. If you can't sign in, ask this installation's operator.",
  github_link_from_profile: "An account with this email already exists, and this GitHub account isn't linked to it. Sign in the way you usually do, then link GitHub from your Profile. If you can't sign in, ask this installation's operator.",
  invite_closed: "Invitations are not being accepted right now. Your invitation code was not used.",
  signin_required: "Sign in to continue.",
};

/** A failed request on this screen: the plain sentence, and the cause behind Details when there is one. */
function FormError({ error }: { error: FailureCopy }) {
  return (
    <div role="alert" className="mt-4 rounded-md bg-down/10 px-3 py-2 text-[13px] text-down">
      <p>{error.headline}</p>
      <ErrorDetails detail={error.detail} shown={error.headline} />
    </div>
  );
}

/** What the two-factor fields are, for the help that appears on hover or focus. */
const CODE_HELP = "The 6-digit number your authenticator app (or Apple Passwords) shows for Trading Scene. "
  + "It changes every 30 seconds, so enter the one shown now.";
const RECOVERY_HELP = "One of the codes you saved when you turned on two-factor sign-in. "
  + "Use one if you can't open your app. Each code works once.";

/** The second step of a sign-in, after the password or a provider has passed. */
function TwoFactorStep({ next }: { next: string }) {
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(null);
  // One attempt at a time: the sixth digit and a click on Continue can arrive together.
  const sending = useRef(false);

  const submit = async (e?: React.FormEvent, typed?: string): Promise<void> => {
    e?.preventDefault();
    const entered = typed ?? value;
    if (sending.current || !entered.trim()) return;
    sending.current = true;
    setBusy(true);
    setErr(null);
    stashBeforeSignIn();
    try {
      const res = await fetch("/api/auth/2fa/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(useRecovery ? { recoveryCode: entered } : { code: entered }),
      });
      if (!res.ok) throw await failedResponse(res);
      const body = (await res.json().catch(() => ({}))) as { user?: { onboarded?: boolean } };
      window.location.href = body.user?.onboarded === false ? `/onboarding?next=${encodeURIComponent(next)}` : next;
    } catch (error) {
      setErr(accountFailure(error, useRecovery ? "recovery" : "code"));
      setValue("");
      setBusy(false);
    } finally {
      sending.current = false;
    }
  };

  return (
    <AuthShell>
      <h1 className="text-center text-[22px] font-semibold text-ink">Two-factor sign-in</h1>
      <p className="mt-1.5 text-center text-[13px] text-ink-muted">
        {useRecovery
          ? "Enter one of the recovery codes you saved when you turned on two-factor sign-in. Each works once."
          : "Your password was right. Now enter the 6-digit code your authenticator app shows for Trading Scene."}
      </p>
      <form onSubmit={submit} className="mt-6" noValidate>
        {useRecovery ? (
          <>
            <label className="block text-[13px] text-ink-muted" htmlFor="second-factor">Recovery code</label>
            <input id="second-factor" autoFocus autoComplete="off" value={value} spellCheck={false}
              inputMode="text" onChange={(e) => setValue(e.target.value)} data-help={RECOVERY_HELP}
              className={`mt-1.5 ${AUTH_FIELD}`} />
          </>
        ) : (
          // The shared six-digit field (OD-2): Apple Passwords and other autofill can offer the code here.
          <OneTimeCodeInput id="second-factor" label="Code" value={value} onChange={setValue} autoFocus help={CODE_HELP}
            disabled={busy} plainClassName={`mt-1.5 ${AUTH_FIELD}`} onComplete={(code) => void submit(undefined, code)} />
        )}
        {err && <FormError error={err} />}
        <button type="submit" disabled={busy || !value.trim()} className={`mt-5 ${PRIMARY_BUTTON}`}>
          {busy ? "Checking…" : "Continue"}
        </button>
      </form>
      <p className="mt-6 text-center text-[13px] text-ink-muted">
        <button type="button" onClick={() => { setUseRecovery(!useRecovery); setValue(""); setErr(null); }}
          className="font-medium text-accent hover:underline">
          {useRecovery ? "Use a code from my app" : "Use a recovery code"}
        </button>
        <span aria-hidden="true" className="mx-2 text-ink-faint">·</span>
        {/* A fresh sign-in replaces the waiting second step; nothing else changes. */}
        <a href={`/login?next=${encodeURIComponent(next)}`} className="font-medium text-accent hover:underline">Start over</a>
      </p>
    </AuthShell>
  );
}

const INVITE_HELP = "The code you were given to join Trading Scene, like ABCDE-12345-FGHJK-67890. "
  + "Capitals and dashes don't matter. Each code works once.";

/**
 * OWNER17:INVITE-01: a new visitor's invitation code. The server checks it,
 * then this page goes to Google; the account is created when Google confirms
 * who they are, and the code is used up only then.
 */
function InviteStep({ next, initialError, onBack }: {
  next: string; initialError: FailureCopy | null; onBack: () => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(initialError);

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !code.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/auth/google/invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The response sets the cookie that carries the Google round trip.
        credentials: "same-origin",
        body: JSON.stringify({ code, next }),
      });
      if (!res.ok) throw await failedResponse(res);
      const body = (await res.json()) as { location?: string };
      if (!body.location) throw new Error("no Google address in the answer");
      stashBeforeSignIn();
      window.location.href = body.location;
    } catch (error) {
      setErr(accountFailure(error, "invite"));
      setBusy(false);
    }
  };

  return (
    <AuthShell>
      <h1 className="text-center text-[22px] font-semibold text-ink">Join with an invitation</h1>
      <p className="mt-1.5 text-center text-[13px] text-ink-muted">
        Enter your invitation code, then confirm who you are with Google. After that you sign in with Google alone.
      </p>
      <form onSubmit={submit} className="mt-6" noValidate>
        <label className="block text-[13px] text-ink-muted" htmlFor="invitation-code">Invitation code</label>
        <input id="invitation-code" autoFocus autoComplete="off" spellCheck={false} autoCapitalize="characters"
          value={code} onChange={(e) => setCode(e.target.value)} maxLength={64} data-help={INVITE_HELP}
          className={`mt-1.5 ${AUTH_FIELD}`} />
        {err && <FormError error={err} />}
        <button type="submit" disabled={busy || !code.trim()} className={`mt-5 ${PRIMARY_BUTTON}`}>
          {busy ? "Checking…" : "Continue with Google"}
        </button>
      </form>
      <p className="mt-6 text-center text-[13px] text-ink-muted">
        Already have an account?{" "}
        <button type="button" onClick={onBack} className="font-medium text-accent hover:underline">Sign in</button>
      </p>
    </AuthShell>
  );
}

function LoginForm() {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const session = useSession();
  const [twoFactor, setTwoFactor] = useState(params.get("step") === "2fa");
  // A refused invitation comes back here with its reason: show it on the code step (not "invite_required").
  const errorCode = params.get("error") ?? "";
  const [inviting, setInviting] = useState(errorCode.startsWith("invite_") && errorCode !== "invite_required");
  const [mode, setMode] = useState<"signin" | "signup">(
    params.get("mode") === "signup" ? "signup" : "signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(() => {
    const known = ERRORS[params.get("error") ?? ""];
    return known ? said(known) : null;
  });

  const google = session?.providers.google ?? false;
  const github = session?.providers.github ?? false;
  const signupsOpen = session?.providers.signups ?? true;
  const invitations = session?.providers.invitations ?? false;
  const signup = mode === "signup";

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    // Before the new session cookie exists: the previous account's data in
    // this browser is put away under its own name (lib/accountStorage).
    stashBeforeSignIn();
    try {
      const res = await fetch(signup ? "/api/auth/signup" : "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The response's Set-Cookie is the whole point of this request.
        credentials: "same-origin",
        body: JSON.stringify(signup
          ? { email, password, displayName: name }
          : { email, password }),
      });
      if (!res.ok) throw await failedResponse(res);
      const body = (await res.json().catch(() => ({}))) as {
        user?: { onboarded?: boolean }; twoFactorRequired?: boolean;
      };
      if (body.twoFactorRequired) {
        setPassword("");
        setBusy(false);
        setTwoFactor(true);
        return;
      }
      // Full navigation, so the proxy re-runs with the new cookie.
      window.location.href = body.user && body.user.onboarded === false
        ? `/onboarding?next=${encodeURIComponent(next)}` : next;
    } catch (error) {
      setErr(accountFailure(error, signup ? "signup" : "signin"));
      setBusy(false);
    }
  };

  const switchMode = (to: "signin" | "signup"): void => {
    setMode(to);
    setErr(null);
  };

  if (twoFactor) return <TwoFactorStep next={next} />;
  if (inviting) {
    return <InviteStep next={next} initialError={err} onBack={() => { setInviting(false); setErr(null); }} />;
  }

  return (
    <AuthShell>
      <h1 className="text-center text-[22px] font-semibold text-ink">
        {signup ? "Create your account" : "Sign in"}
      </h1>
      <p className="mt-1.5 text-center text-[13px] text-ink-muted">
        {signup
          ? "Your charts, watchlists and alerts — on every device."
          : "Welcome back. You stay signed in on this device for 90 days."}
      </p>

      {(google || github) && (
        <>
          {google && (
            <a href={`/api/auth/google/start?next=${encodeURIComponent(next)}`} onClick={stashBeforeSignIn}
              className={`mt-6 ${SECONDARY_BUTTON}`}>
              <GoogleMark />
              <span>{signup ? "Sign up with Google" : "Continue with Google"}</span>
            </a>
          )}
          {github && (
            <a href={`/api/auth/github/start?next=${encodeURIComponent(next)}`} onClick={stashBeforeSignIn}
              className={`${google ? "mt-2.5" : "mt-6"} ${SECONDARY_BUTTON}`}>
              <GithubMark />
              <span>{signup ? "Sign up with GitHub" : "Continue with GitHub"}</span>
            </a>
          )}
          <div className="my-5 flex items-center gap-3 text-[12px] uppercase tracking-wide text-ink-faint">
            <span className="h-px flex-1 bg-border" />or<span className="h-px flex-1 bg-border" />
          </div>
        </>
      )}

      <form onSubmit={submit} className={google || github ? "" : "mt-6"} noValidate>
        {signup && (
          <>
            <label className="block text-[13px] text-ink-muted" htmlFor="name">Name</label>
            <input id="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)}
              placeholder="How you appear on your profile" className={`mt-1.5 ${AUTH_FIELD}`} maxLength={80} />
            <div className="h-4" />
          </>
        )}
        <label className="block text-[13px] text-ink-muted" htmlFor="email">
          {signup ? "Email" : "Email or username"}
        </label>
        <input id="email" name="email" type={signup ? "email" : "text"} autoComplete={signup ? "email" : "username"}
          autoFocus={!google && !github} value={email} onChange={(e) => setEmail(e.target.value)}
          data-help={signup ? undefined
            : "The email you signed up with. The original administrator can type the administrator username instead."}
          className={`mt-1.5 ${AUTH_FIELD}`} />

        <label className="mt-4 block text-[13px] text-ink-muted" htmlFor="password">Password</label>
        <input id="password" name="password" type="password"
          autoComplete={signup ? "new-password" : "current-password"}
          value={password} onChange={(e) => setPassword(e.target.value)}
          className={`mt-1.5 ${AUTH_FIELD}`} />
        {signup && <p className="mt-1.5 text-[12px] text-ink-faint">At least 8 characters.</p>}

        {err && <FormError error={err} />}

        <button type="submit"
          disabled={busy || !email || !password || (signup && password.length < 8)}
          className={`mt-5 ${PRIMARY_BUTTON}`}>
          {busy ? (signup ? "Creating account…" : "Signing in…") : (signup ? "Create account" : "Sign in")}
        </button>
      </form>

      {invitations && !signupsOpen && !signup && (
        <p className="mt-6 text-center text-[13px] text-ink-muted">
          New here?{" "}
          {/* accent-is-meaning: a link to the invitation step, not a selection. */}
          <button type="button" onClick={() => { setInviting(true); setErr(null); }}
            className="font-medium text-accent hover:underline">
            I have an invitation code
          </button>
        </p>
      )}

      {(signupsOpen || signup) && (
        <p className="mt-6 text-center text-[13px] text-ink-muted">
          {signup ? "Already have an account? " : "New here? "}
          {/* accent-is-meaning: a link to the other form, not a selection. */}
          <button type="button" onClick={() => switchMode(signup ? "signin" : "signup")}
            className="font-medium text-accent hover:underline">
            {signup ? "Sign in" : "Create an account"}
          </button>
        </p>
      )}
    </AuthShell>
  );
}

export default function LoginPage() {
  // useSearchParams needs a Suspense boundary during static prerendering.
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
