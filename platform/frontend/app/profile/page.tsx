"use client";
/**
 * Profile settings: who you are, how you sign in, and the account itself.
 *
 * Laid out as TradingView's settings pages are: a section list on the left, the
 * section on the right, each change saved by its own button.
 */
import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { INSTALLATION_CONTROLS_COPY, OWNER_UNDELETABLE_COPY } from "@/lib/accountCopy";
import { forgetAccountStorage, isInstallationOwner, refreshSession, signOut, useSession } from "@/lib/session";
import { Avatar, GithubMark, GoogleMark } from "@/components/AuthShell";
import {
  EmailVerificationCard, LoginHistoryCard, TwoFactorCard, sendAccountRequest as send,
} from "@/components/AccountSecurity";
import { Button, Card as Panel, CardHeader, FormRow, PAGE_TAB, PageHeader, PageShell, TextInput } from "@/components/ui";
import { OneTimeCodeInput } from "@/components/OneTimeCodeInput";
import { ConnectedApps } from "./ConnectedApps";

type Section = "profile" | "security" | "apps" | "account";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "profile", label: "Public profile" },
  { id: "security", label: "Password & sign-in" },
  { id: "apps", label: "Connected applications" },
  { id: "account", label: "Account" },
];

/**
 * A section, on the shared card: `--ts-surface`, the strong outer line, radius
 * 6 and the 14px `CardHeader` — the surface every other page's sections use.
 * This page used to draw its own (radius 8, `surface-2`, a 15px heading), a
 * second product's card inside the first.
 */
function Card({ title, children, danger }: { title: string; children: ReactNode; danger?: boolean }) {
  return (
    <Panel>
      <CardHeader title={danger ? <span className="text-down">{title}</span> : title} />
      <div className="p-4">{children}</div>
    </Panel>
  );
}

function Notice({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <p role={ok ? "status" : "alert"} className={`mt-3 text-[13px] ${ok ? "text-up" : "text-down"}`}>{children}</p>
  );
}

export default function ProfilePage() {
  const session = useSession();
  const user = session?.user ?? null;
  const [section, setSection] = useState<Section>("profile");

  const [name, setName] = useState("");
  const [nameMsg, setNameMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [current, setCurrent] = useState("");
  const [fresh, setFresh] = useState("");
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirm, setConfirm] = useState("");
  const [delCode, setDelCode] = useState("");
  const [delPassword, setDelPassword] = useState("");
  const [delMsg, setDelMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (user) setName(user.displayName); }, [user?.id, user?.displayName]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!session) return <PageShell width="narrow"><PageHeader title="Profile" /></PageShell>;
  if (!user) {
    return (
      <PageShell width="narrow">
        <PageHeader title="Profile" />
        <Link href="/login?next=/profile" className="text-accent hover:underline">Sign in to see your profile</Link>
      </PageShell>
    );
  }

  const saveName = async (): Promise<void> => {
    setBusy(true); setNameMsg(null);
    try {
      await send("/api/auth/profile", "PATCH", { displayName: name });
      await refreshSession();
      setNameMsg({ ok: true, text: "Saved." });
    } catch (e) { setNameMsg({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };

  const savePassword = async (): Promise<void> => {
    setBusy(true); setPwMsg(null);
    try {
      await send("/api/auth/password", "POST",
        user.hasPassword ? { currentPassword: current, newPassword: fresh } : { newPassword: fresh });
      setCurrent(""); setFresh("");
      await refreshSession();
      setPwMsg({ ok: true, text: "Password saved. Your other devices have been signed out." });
    } catch (e) { setPwMsg({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };

  /*
   * OD-6: a fresh credential every time. The code when two-factor is on, else
   * the password when there is one; an account that only signs in through
   * Google or GitHub has neither, and then signs in again with its provider
   * first: the server deletes only within 10 minutes of that (R25 F-PLAT-2).
   */
  const deleteWith: "code" | "password" | "none" = user.twoFactorEnabled ? "code" : user.hasPassword ? "password" : "none";
  const deleteReady = confirm === "DELETE"
    && (deleteWith === "none" || (deleteWith === "code" ? delCode.length === 6 : delPassword.length > 0));
  const deleteAccount = async (code = delCode): Promise<void> => {
    if (busy) return;
    setBusy(true); setDelMsg(null);
    try {
      await send("/api/auth/account", "DELETE", {
        confirm,
        ...(deleteWith === "code" ? { credential: { code } } : deleteWith === "password" ? { credential: { password: delPassword } } : {}),
      });
      setDelCode(""); setDelPassword("");
      // Nothing of this account stays in this browser.
      forgetAccountStorage();
      window.location.href = "/login";
    } catch (e) {
      setDelMsg((e as Error).message);
      setDelCode("");
      setBusy(false);
    }
  };

  /*
   * OWNER17:LANE-D: one personal account type — no "Administrator"/"Standard"
   * label. The operator capability (`role = 'admin'`, installation-wide
   * controls only) is said as what it adds; only the installation owner
   * account cannot be deleted (inventory §4.10).
   */
  const operator = user.role === "admin";
  const owner = isInstallationOwner(session);
  const since = new Date(user.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

  return (
    /*
     * R24 F: Profile lives in the workstation frame like every other page — the
     * rail, the account cell and the header band — instead of a separate
     * website-style page with its own logo bar and "Back to chart". Its four
     * sections are the page's own tab strip; Sign out is the header action.
     */
    <PageShell width="narrow">
      <PageHeader
        title="Profile"
        leading={<Avatar name={user.displayName} url={user.avatarUrl} size={40} />}
        description={<>{user.displayName}{user.email ? ` · ${user.email}` : ""}</>}
        actions={<Button variant="ghost" className="text-down hover:bg-down/10" onClick={() => void signOut()}>Sign out</Button>}
        tabs={
      <nav className="flex flex-wrap gap-x-6 border-b border-border max-sm:gap-x-4" aria-label="Profile sections">
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" onClick={() => setSection(s.id)}
            aria-current={section === s.id ? "page" : undefined}
            aria-pressed={section === s.id}
            className={PAGE_TAB}>
            {s.label}
          </button>
        ))}
      </nav>
        }
      />

      <div className="min-w-0 space-y-4">
          {section === "profile" && (
            <Card title="Public profile">
              {/* R25: a settings form — each label and its help on the left, the control on the right, one edge. */}
              <div className="-my-3.5">
                <FormRow label="Picture"
                  help={user.avatarUrl ? "Your picture comes from your Google account." : "Link Google to use your Google picture."}>
                  <Avatar name={name || user.displayName} url={user.avatarUrl} size={56} />
                </FormRow>
                <FormRow label="Display name" htmlFor="display-name">
                  <div className="flex flex-wrap items-center gap-2">
                    <TextInput id="display-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)}
                      className="block w-full max-w-sm" />
                    <Button variant="primary" disabled={busy || !name.trim() || name.trim() === user.displayName}
                      onClick={() => void saveName()}>Save</Button>
                  </div>
                  {nameMsg && <Notice ok={nameMsg.ok}>{nameMsg.text}</Notice>}
                </FormRow>
                <FormRow label="Email"><p className="truncate pt-1.5 text-[14px] text-ink">{user.email ?? "—"}</p></FormRow>
                {operator && (
                  <FormRow label="Installation"><p className="pt-1.5 text-[13px] text-ink-muted">{INSTALLATION_CONTROLS_COPY}</p></FormRow>
                )}
                <FormRow label="Member since"><p className="pt-1.5 text-[14px] text-ink">{since}</p></FormRow>
              </div>
            </Card>
          )}

          {section === "security" && (
            <>
              {/* The operator capability counts as verified on the server (auth.ts, identity work). */}
              {!operator && <EmailVerificationCard user={user} emailConfigured={session.providers.email} />}

              <Card title="Password">
                {user.passwordManagedByServer ? (
                  <p className="text-[13px] text-ink-muted">
                    This account&apos;s password is set on the server (ADMIN_PASSWORD_HASH), not here.
                  </p>
                ) : (
                  <form onSubmit={(e) => { e.preventDefault(); void savePassword(); }}>
                    {/* R25 (review F7): the settings-row grammar, as on Public profile. */}
                    <div className="-my-3.5">
                    {user.hasPassword ? (
                      <FormRow label="Current password" htmlFor="current">
                        <TextInput id="current" type="password" autoComplete="current-password" value={current}
                          onChange={(e) => setCurrent(e.target.value)} className="block w-full max-w-sm" />
                      </FormRow>
                    ) : (
                      <p className="py-3.5 text-[13px] text-ink-muted">
                        You sign in with a linked account. Set a password to sign in with your email too.
                      </p>
                    )}
                    <FormRow label="New password" htmlFor="new" help="At least 8 characters.">
                      <TextInput id="new" type="password" autoComplete="new-password" value={fresh}
                        onChange={(e) => setFresh(e.target.value)} className="block w-full max-w-sm" />
                    </FormRow>
                    </div>
                    <div className="mt-4">
                      <Button type="submit" variant="primary" disabled={busy || fresh.length < 8 || (user.hasPassword && !current)}>
                        {user.hasPassword ? "Change password" : "Set password"}
                      </Button>
                    </div>
                    {pwMsg && <Notice ok={pwMsg.ok}>{pwMsg.text}</Notice>}
                  </form>
                )}
              </Card>

              <Card title="Google">
                <div className="flex flex-wrap items-center gap-3">
                  <GoogleMark />
                  <span className="text-[14px]">
                    {user.googleLinked ? "Linked — you can sign in with Google." : "Not linked."}
                  </span>
                  {!user.googleLinked && session.providers.google && (
                    <a href="/api/auth/google/start?mode=link&next=/profile">
                      <Button>Link Google account</Button>
                    </a>
                  )}
                </div>
                {!session.providers.google && !user.googleLinked && (
                  <p className="mt-2 text-[12px] text-ink-faint">Google sign-in is not configured on this server.</p>
                )}
                {/* The server links an unverified account only to an identity with its own address. */}
                {!user.emailVerified && !user.googleLinked && session.providers.google && (
                  <p className="mt-2 text-[12px] text-ink-faint">
                    Verify your email first, or link a Google account that uses this same address.
                  </p>
                )}
              </Card>

              {(session.providers.github || user.githubLinked) && (
                <Card title="GitHub">
                  <div className="flex flex-wrap items-center gap-3">
                    <GithubMark />
                    <span className="text-[14px]">
                      {user.githubLinked ? "Linked — you can sign in with GitHub." : "Not linked."}
                    </span>
                    {!user.githubLinked && (
                      <a href="/api/auth/github/start?mode=link&next=/profile">
                        <Button>Link GitHub account</Button>
                      </a>
                    )}
                  </div>
                  {!user.emailVerified && !user.githubLinked && (
                    <p className="mt-2 text-[12px] text-ink-faint">
                      Verify your email first, or link a GitHub account that uses this same address.
                    </p>
                  )}
                </Card>
              )}

              <TwoFactorCard user={user} />

              <Card title="Sessions">
                <p className="text-[13px] text-ink-muted">
                  Signed in on a computer you no longer use? Sign out of every device, this one included.
                </p>
                <div className="mt-4">
                  <Button onClick={() => void signOut(true)}>Sign out everywhere</Button>
                </div>
              </Card>

              <LoginHistoryCard />
            </>
          )}

          {section === "apps" && (
            <ConnectedApps twoFactorEnabled={user.twoFactorEnabled}
              hasPassword={user.hasPassword || user.passwordManagedByServer} />
          )}

          {section === "account" && (
            <Card title="Delete account" danger>
              {owner ? (
                <p className="text-[13px] text-ink-muted">{OWNER_UNDELETABLE_COPY}</p>
              ) : (
                <>
                  <p className="text-[13px] text-ink-muted">
                    Deletes your account and everything in it — alerts, watchlists, layouts, drawings, scripts,
                    devices and sign-in history — and signs this browser out. This cannot be undone.
                  </p>
                  <p className="mt-2 text-[12px] text-ink-faint">
                    If you were in a package, a cohort that has finished and paid you out keeps its ledger under an
                    anonymous reference, never your name or email. While a cohort is still running or owes you money,
                    the account can&apos;t be deleted yet.
                  </p>
                  <p className="mt-2 text-[12px] text-ink-faint">
                    Trading first: while you have an open position, a working order or a signal still being delivered,
                    the account can&apos;t be deleted, and nothing is closed or cancelled for you. When it is deleted, your
                    automations and Execution Bot bots are stopped for good, their webhook secrets stop working, your
                    stored exchange API keys are erased from the live database (an operator&apos;s backups may still hold
                    their encrypted copy), and your trade history stays as a record. Revoke the API key at your exchange
                    too: that is what truly ends it.
                  </p>
                  <label className="mt-4 block text-[13px] text-ink-muted" htmlFor="confirm">Type DELETE to confirm</label>
                  <TextInput id="confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)}
                    autoComplete="off" className="mt-1.5 block w-full max-w-xs" />
                  <div className="mt-3">
                    {deleteWith === "code" && (
                      <OneTimeCodeInput id="delete-code" label="6-digit code from your authenticator app" value={delCode}
                        onChange={setDelCode} disabled={busy}
                        onComplete={(code) => { if (confirm === "DELETE") void deleteAccount(code); }} />
                    )}
                    {deleteWith === "password" && (
                      <>
                        <label className="block text-[13px] text-ink-muted" htmlFor="delete-password">Your password</label>
                        <TextInput id="delete-password" type="password" autoComplete="current-password" value={delPassword}
                          onChange={(e) => setDelPassword(e.target.value)} className="mt-1.5 block w-full max-w-xs" />
                      </>
                    )}
                    {deleteWith === "none" && (
                      <>
                        <p className="text-[12px] text-ink-faint">
                          This account signs in only through Google or GitHub and has no password or two-factor. To confirm
                          it&apos;s you, sign in again with your provider, then delete within 10 minutes.
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {user.googleLinked && (
                            <a href="/api/auth/google/start?next=/profile"><Button>Sign in again with Google</Button></a>
                          )}
                          {user.githubLinked && (
                            <a href="/api/auth/github/start?next=/profile"><Button>Sign in again with GitHub</Button></a>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                  <div className="mt-4">
                    <Button variant="danger" disabled={busy || !deleteReady} onClick={() => void deleteAccount()}>
                      {busy ? "Deleting…" : "Delete my account"}
                    </Button>
                  </div>
                  {delMsg && <Notice ok={false}>{delMsg}</Notice>}
                </>
              )}
            </Card>
          )}
      </div>
    </PageShell>
  );
}
