"use client";
/**
 * Members, for the main administrator (OWNER_EMAIL): every account that has
 * signed up, newest first, and making an account an administrator or an
 * ordinary user again.
 *
 * The server decides who may see this (`/api/admin/members` answers 403
 * `owner_only` to anyone else); the page only follows that. A role change goes
 * through the same confirmation dialog as the Bot commands, so it asks for the
 * authenticator code (or the password when two-factor is off). The changed
 * account is signed out everywhere and gets its new role at its next sign-in.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Card, Empty, Loading, Notice, PageHeader, PageShell, TextInput } from "@/components/ui";
import { StepUpDialog } from "@/components/bot/StepUpDialog";
import type { DialogResult } from "@/components/bot/commandRunner";
import { membersApi, type MemberAccount } from "@/lib/api";
import { accountFailure } from "@/lib/accountCopy";
import type { FailureCopy } from "@/lib/errorCopy";
import { ErrorDetails } from "@/components/ErrorDetails";
import { useSession } from "@/lib/session";

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const at = (iso: string | null) => (iso ? when.format(new Date(iso)) : "—");
const WITH: Record<MemberAccount["signedUpWith"][number], string> = { password: "Email", google: "Google", github: "GitHub" };
const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** ACCT-01: the page's one-line purpose (copy only). */
const MEMBERS_PURPOSE = "People who can sign in to this Trading Scene, and who are administrators.";

/** Why a row offers no button, as visible text (copy only: the same rows as before offer none). */
const CANNOT_CHANGE_YOURS = "You can't change your own role.";
const CANNOT_CHANGE_ORIGINAL = "The original administrator's role never changes.";

/** The kinds of account this page talks about, in plain words. */
const ROLE_HELP = [
  ["Main administrator (you)", "Sees this page and decides who is an administrator. Set by the server's configuration, not from this page."],
  ["Administrator", "Can use everything: trading automations, the Execution Bot, packages, research and operations."],
  ["Member", "An ordinary account with its own charts, watchlists and alerts. Administrator pages are hidden from members."],
  ["Original administrator", `The account set up with the server's administrator username. ${CANNOT_CHANGE_ORIGINAL}`],
] as const;

export default function MembersPage() {
  const session = useSession();
  const owner = !!session?.user?.owner;
  const [members, setMembers] = useState<MemberAccount[] | null>(null);
  const [you, setYou] = useState<string | null>(null);
  const [error, setError] = useState<FailureCopy | null>(null);
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState<{ member: MemberAccount; role: MemberAccount["role"] } | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await membersApi.list();
      setMembers(res.members); setYou(res.you); setError(null);
    } catch (e) { setError(accountFailure(e, "account")); }
  }, []);
  useEffect(() => { if (owner) void load(); }, [owner, load]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!members || !q) return members ?? [];
    return members.filter((m) => `${m.displayName} ${m.email ?? ""}`.toLowerCase().includes(q));
  }, [members, filter]);
  const newCount = useMemo(
    () => (members ?? []).filter((m) => Date.now() - new Date(m.createdAt).getTime() < NEW_FOR_MS).length, [members]);
  const adminCount = (members ?? []).filter((m) => m.role === "admin").length;

  if (session === null) return <PageShell><Loading>Checking your account…</Loading></PageShell>;
  if (!owner) {
    return (
      <PageShell width="narrow">
        <PageHeader title="Members" />
        <Notice tone="info">Only the main administrator can see the members list and change who is an administrator.</Notice>
      </PageShell>
    );
  }

  const confirm = async (credential: { password?: string; code?: string }): Promise<DialogResult> => {
    const t = target!;
    try {
      await membersApi.setRole(t.member.id, t.role, credential);
      setDone(`${t.member.email ?? t.member.displayName} is now ${t.role === "admin" ? "an administrator" : "a member"}. `
        + "They have been signed out and get the change when they sign in again.");
      await load();
      return { close: true };
    } catch (e) { return { close: false, error: accountFailure(e, "account").headline }; }
  };

  return (
    <PageShell>
      <PageHeader title="Members"
        description={`${MEMBERS_PURPOSE} Newest sign-ups first.`}
        actions={<Button onClick={() => void load()}>Refresh</Button>} />

      {done && <Notice tone="success" onDismiss={() => setDone(null)}>{done}</Notice>}
      {error && (
        <Notice tone="error" role="alert">
          Could not load the members list. {error.headline}
          <ErrorDetails detail={error.detail} shown={error.headline} />
        </Notice>
      )}

      {members === null && !error ? <Loading /> : members && (
        <Card>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-border px-4 py-3 text-[13px] text-ink-muted">
            <span><span className="text-ink tabular">{members.length}</span> accounts</span>
            <span><span className="text-ink tabular">{newCount}</span> new in the last 7 days</span>
            <span><span className="text-ink tabular">{adminCount}</span> administrators</span>
            <span className="ml-auto w-full sm:w-64">
              <TextInput placeholder="Search name or email" value={filter} aria-label="Search members"
                onChange={(e) => setFilter(e.target.value)} />
            </span>
          </div>
          <dl className="grid gap-x-4 gap-y-1 border-b border-border px-4 py-3 text-[12px] sm:grid-cols-[max-content_1fr]">
            {ROLE_HELP.map(([term, meaning]) => (
              <div key={term} className="contents">
                <dt className="text-ink">{term}</dt><dd className="text-ink-muted">{meaning}</dd>
              </div>
            ))}
          </dl>
          {shown.length === 0 ? <Empty>{members.length === 0 ? "Nobody has signed up yet." : "No account matches."}</Empty> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-[13px] tabular">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-ink-muted">
                    <th className="px-3 py-1.5">Account</th><th className="px-3 py-1.5">Signed up</th>
                    <th className="px-3 py-1.5">With</th><th className="px-3 py-1.5">Last sign-in</th>
                    <th className="px-3 py-1.5">Role</th><th className="px-3 py-1.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((m) => {
                    const isNew = Date.now() - new Date(m.createdAt).getTime() < NEW_FOR_MS;
                    const locked = m.original || m.id === you;
                    return (
                      <tr key={m.id} className="border-b border-border last:border-b-0">
                        <td className="px-3 py-1.5">
                          <span className="text-ink">{m.displayName}</span>
                          {isNew && <span className="ml-2 rounded-sm bg-up/15 px-1.5 py-px text-[11px] text-up">new</span>}
                          <span className="block text-xs text-ink-faint">
                            {m.email ?? "no email"}{m.email && !m.emailVerified ? " · not verified" : ""}
                          </span>
                        </td>
                        <td className="px-3 py-1.5">{at(m.createdAt)}</td>
                        <td className="px-3 py-1.5">{m.signedUpWith.map((w) => WITH[w]).join(", ") || "—"}</td>
                        <td className="px-3 py-1.5">{at(m.lastLoginAt)}</td>
                        <td className="px-3 py-1.5">
                          {m.role === "admin" ? <span className="text-ink">Administrator</span> : <span className="text-ink-muted">Member</span>}
                          {m.id === you && <span className="block text-xs text-ink-faint">you · main administrator</span>}
                          {m.original && <span className="block text-xs text-ink-faint">original administrator</span>}
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          {!locked && (m.role === "user"
                            ? <Button onClick={() => setTarget({ member: m, role: "admin" })}>Make administrator</Button>
                            : <Button variant="danger" onClick={() => setTarget({ member: m, role: "user" })}>Remove administrator</Button>)}
                          {locked && (
                            <span className="text-xs text-ink-faint">{m.id === you ? CANNOT_CHANGE_YOURS : CANNOT_CHANGE_ORIGINAL}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <StepUpDialog open={target !== null}
        title={target?.role === "admin" ? `Make ${target.member.email ?? target.member.displayName} an administrator` : `Remove ${target?.member.email ?? target?.member.displayName ?? ""} as administrator`}
        intro={target?.role === "admin"
          ? "An administrator can use everything: trading automations, the Execution Bot, packages, research and operations. They will be signed out and get it at their next sign-in."
          : "They become a member again (an ordinary account) and are signed out everywhere."}
        confirmLabel={target?.role === "admin" ? "Make administrator" : "Remove administrator"}
        danger={target?.role === "user"} allowsPassword
        onCancel={() => setTarget(null)} onConfirm={confirm} />
    </PageShell>
  );
}
