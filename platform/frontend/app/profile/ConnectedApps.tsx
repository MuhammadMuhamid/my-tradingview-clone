"use client";
/**
 * Profile → Connected applications (MCP-01).
 *
 * Lets the signed-in person connect an AI app on their own computer (Claude
 * Code, Codex) to THEIR account through the local Trading Scene MCP server:
 * create a connection (confirmed with the authenticator code, or the password
 * when two-factor is off; an account with neither turns on two-factor first),
 * copy its token once, see the exact commands, and revoke it.
 *
 * The token lives only in this component's state until "Done" and is never
 * written to storage. The server keeps only its hash.
 *
 * MCP-03: beyond the two presets, the person may tick extra abilities
 * (drawings, layouts, watchlists, alerts, research). Each is off unless ticked,
 * described in the server's own plain words, and fixed for the connection's
 * life: a connection never gains an ability; the person creates a new one.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  aiConnectionAbilitiesApi, aiConnectionsApi, ApiError,
  type AiConnection, type AiConnectionAbility, type AiConnectionCreated,
} from "@/lib/api";
import { Button, Card, CardHeader, TextInput } from "@/components/ui";
import { OneTimeCodeInput } from "@/components/OneTimeCodeInput";

type Access = "look" | "edit";

const ACCESS: { id: Access; label: string; help: string }[] = [
  { id: "look", label: "Look only",
    help: "It can see market data, your charts and the studies on them, your drawings, watchlists and alert settings, and your scripts, and check scripts. On its own it cannot change anything; extra abilities you tick below are added on top." },
  { id: "edit", label: "Look and edit my charts",
    help: "Also add or remove studies on your chart panes and save your own scripts. The connected app can undo its own changes while it keeps running (its last 50)." },
];

const presetLabel = (scopes: string[]): string =>
  scopes.includes("workspace:write") || scopes.includes("scripts:write") ? "Look and edit my charts" : "Look only";

/** The preset, plus every extra ability the connection was created with, by name. */
const accessLabel = (scopes: string[], abilities: AiConnectionAbility[] | null): string => {
  const extra = (abilities ?? []).filter((a) => scopes.includes(a.scope)).map((a) => a.label);
  return extra.length ? `${presetLabel(scopes)} + ${extra.join(", ")}` : presetLabel(scopes);
};

/*
 * R20-06: what a set of scopes can DO, from the scopes themselves, so a
 * "Look only" base never reads as read-only when a write was ticked on top.
 * Writes are `…:write`; `research:run` starts work but changes no saved data.
 */
export function grantEffect(scopes: readonly string[]): "changes" | "runs" | "read" {
  if (scopes.some((scope) => scope.endsWith(":write"))) return "changes";
  return scopes.some((scope) => scope.endsWith(":run")) ? "runs" : "read";
}
const EFFECT_TEXT = { changes: "can change your data", runs: "can start and cancel research runs", read: "read only" } as const;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

function lastUsed(iso: string | null): string {
  if (!iso) return "never used";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 2) return "used just now";
  if (mins < 60) return `used ${mins} min ago`;
  if (mins < 48 * 60) return `used ${Math.round(mins / 60)} h ago`;
  return `used ${day(iso)}`;
}

const STATUS_TEXT: Record<AiConnection["status"], string | null> = {
  active: null,
  expired: "Expired — create a new one",
  ended: "Disconnected — you signed out everywhere or your password or role changed",
};

/** A command or key to copy, with its Copy button (also used by Research → Computers). */
export function Code({ children, label }: { children: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5">
      <pre className="overflow-x-auto whitespace-pre rounded-md border border-border bg-surface-2 p-2.5 text-[12px] leading-5"
        aria-label={label}>{children}</pre>
      <button type="button" className="mt-1 text-[12px] text-ink-muted underline hover:text-ink"
        onClick={() => { void navigator.clipboard?.writeText(children).then(() => setCopied(true)); }}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Created({ created, onDone }: { created: AiConnectionCreated; onDone: () => void }) {
  const dir = created.connect.backendDir ?? "/path/to/Trading-Scene/platform/platform/backend";
  const file = "$HOME/.trading-scene/mcp-token";
  const launch = `npm --silent --prefix "${dir}" run mcp`;
  const env = `TRADING_SCENE_TOKEN_FILE="${file}"`;
  const url = `TRADING_SCENE_URL=${created.connect.url}`;
  return (
    <div className="mt-4 rounded-md border border-border p-3">
      <p className="text-[14px] font-medium">“{created.connection.name}” is ready. Copy its key now — it is shown only once.</p>
      <Code label="Connection key">{created.token}</Code>

      <p className="mt-4 text-[13px] font-medium">1. Save the key in a private file (recommended)</p>
      <p className="text-[12px] text-ink-faint">Copy the key above, then run this in Terminal. Only you can read the file; the key is not put in any app&apos;s settings.</p>
      <Code label="Save the key">{`(umask 077; mkdir -p "$HOME/.trading-scene" && pbpaste > "${file}")`}</Code>
      <p className="text-[12px] text-ink-faint">Not on a Mac? Paste the key into that file with an editor, then run chmod 600 on it.</p>

      <p className="mt-4 text-[13px] font-medium">2. Connect Claude Code</p>
      {!created.connect.backendDir && (
        <p className="text-[12px] text-ink-faint" data-testid="ai-backend-folder-hint">
          In each command below, replace {dir} with your Trading Scene backend folder (the one with package.json).
        </p>
      )}
      <Code label="Claude Code command">{`claude mcp add trading-scene -e ${env} -e ${url} -- ${launch}`}</Code>

      <p className="mt-4 text-[13px] font-medium">2. Or connect Codex</p>
      <Code label="Codex command">{`codex mcp add trading-scene --env ${env} --env ${url} -- ${launch}`}</Code>
      <p className="text-[12px] text-ink-faint">Or add this to ~/.codex/config.toml (use your full home folder path):</p>
      <Code label="Codex config">{`[mcp_servers.trading-scene]
command = "npm"
args = ["--silent", "--prefix", "${dir}", "run", "mcp"]
env = { TRADING_SCENE_TOKEN_FILE = "<your home folder>/.trading-scene/mcp-token", TRADING_SCENE_URL = "${created.connect.url}" }`}</Code>

      <p className="mt-4 text-[13px] text-ink-muted">
        3. Trading Scene must be running on this computer. Then ask the app: <em>what is on my chart?</em> Changes it makes
        appear in a chart that is already open after you reload the page.
      </p>
      <div className="mt-3"><Button variant="primary" onClick={onDone}>Done — I saved the key</Button></div>
    </div>
  );
}

export function ConnectedApps({ twoFactorEnabled, hasPassword }: { twoFactorEnabled: boolean; hasPassword: boolean }) {
  const [list, setList] = useState<AiConnection[] | null>(null);
  const [name, setName] = useState("Claude Code");
  const [access, setAccess] = useState<Access>("look");
  const [abilities, setAbilities] = useState<AiConnectionAbility[] | null>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [askWith, setAskWith] = useState<"code" | "password" | "none">(twoFactorEnabled ? "code" : hasPassword ? "password" : "none");
  // Turning on two-factor in the card above makes this usable without a reload.
  useEffect(() => { setAskWith(twoFactorEnabled ? "code" : hasPassword ? "password" : "none"); }, [twoFactorEnabled, hasPassword]);
  const [created, setCreated] = useState<AiConnectionCreated | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setList((await aiConnectionsApi.list()).connections); }
    catch (e) { setMessage({ ok: false, text: (e as Error).message }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // An older server has no extra abilities to offer; the presets still work.
  useEffect(() => {
    aiConnectionAbilitiesApi.list().then((r) => setAbilities(r.extra)).catch(() => setAbilities([]));
  }, []);

  /** Ticking an ability ticks what it needs; unticking a need unticks what depends on it. */
  const toggle = (scope: string, on: boolean): void => {
    const all = abilities ?? [];
    setExtra((cur) => {
      const next = new Set(cur);
      if (on) {
        next.add(scope);
        for (const need of all.find((a) => a.scope === scope)?.needs ?? []) next.add(need);
      } else {
        next.delete(scope);
        for (const a of all) if (a.needs.includes(scope)) next.delete(a.scope);
      }
      return all.map((a) => a.scope).filter((s) => next.has(s));
    });
  };

  const ready = name.trim().length > 0 && name.trim().length <= 60
    && (askWith === "code" ? code.length === 6 : askWith === "password" && password.length > 0);

  const create = async (withCode = code): Promise<void> => {
    if (busy) return;
    setBusy(true); setMessage(null);
    try {
      const credential = askWith === "code" ? { code: withCode } : askWith === "password" ? { password } : undefined;
      setCreated(extra.length
        ? await aiConnectionAbilitiesApi.create(name.trim(), access, extra, credential)
        : await aiConnectionsApi.create(name.trim(), access, credential));
      setCode(""); setPassword(""); setExtra([]);
      await load();
    } catch (e) {
      // The server decides which credential it wants; follow it.
      if (e instanceof ApiError && e.method) setAskWith(e.method === "totp" ? "code" : "password");
      setMessage({ ok: false, text: (e as Error).message });
      setCode("");
    }
    setBusy(false);
  };

  const revoke = async (id: string): Promise<void> => {
    setBusy(true); setMessage(null);
    try { await aiConnectionsApi.revoke(id); setConfirmRevoke(null); await load(); setMessage({ ok: true, text: "Revoked. It stops working immediately." }); }
    catch (e) { setMessage({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };

  const rename = async (): Promise<void> => {
    if (!renaming) return;
    setBusy(true); setMessage(null);
    try { await aiConnectionsApi.rename(renaming.id, renaming.name.trim()); setRenaming(null); await load(); }
    catch (e) { setMessage({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader title="Connected applications" />
      <div className="p-4">
        <p className="text-[13px] text-ink-muted">
          Let an app such as Claude Code or Codex work with YOUR Trading Scene account. It can only do what you allow.
          It can never place orders, see exchange keys, or touch another person&apos;s account.
        </p>
        <p className="mt-2 text-[13px] text-ink-muted" data-profile-computers-link>
          Computers that run your research (backtests and searches) are connected separately, in{" "}
          {/* accent-is-meaning: a link to the page where computers are connected */}
          <Link className="text-accent underline-offset-2 hover:underline" href="/research?tab=computers">Research → Computers</Link>.
        </p>

        {created ? (
          <Created created={created} onDone={() => setCreated(null)} />
        ) : (
          <form className="mt-4 max-w-md" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <label className="block text-[13px] text-ink-muted" htmlFor="ai-name">Name</label>
            <TextInput id="ai-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)}
              className="mt-1.5 block w-full" />
            <fieldset className="mt-4">
              <legend className="text-[13px] text-ink-muted">What it may do</legend>
              {ACCESS.map((a) => (
                <label key={a.id} className="mt-2 flex items-start gap-2 text-[14px]" data-help={a.help}>
                  <input type="radio" name="ai-access" value={a.id} checked={access === a.id}
                    onChange={() => setAccess(a.id)} className="mt-1" />
                  <span>{a.label}<span className="block text-[12px] text-ink-faint">{a.help}</span></span>
                </label>
              ))}
            </fieldset>
            {abilities && abilities.length > 0 && (
              <fieldset className="mt-4" data-testid="ai-extra-abilities">
                <legend className="text-[13px] text-ink-muted">It may also — each is off unless you tick it</legend>
                {abilities.map((a) => {
                  const neededBy = abilities.filter((b) => b.needs.includes(a.scope) && extra.includes(b.scope));
                  return (
                    <label key={a.scope} className="mt-2 flex items-start gap-2 text-[14px]" data-help={a.help}>
                      <input type="checkbox" checked={extra.includes(a.scope)} onChange={(e) => toggle(a.scope, e.target.checked)}
                        className="mt-1" />
                      <span>{a.label}<span className="block text-[12px] text-ink-faint">{a.help}
                        {neededBy.length > 0 && ` Needed by “${neededBy.map((b) => b.label).join(", ")}”.`}</span></span>
                    </label>
                  );
                })}
                <p className="mt-2 text-[12px] text-ink-faint">
                  None of these can place orders, run the Bot, start a live strategy or change installation-wide settings.
                  A connection keeps the abilities it was created with. To allow more later, create a new connection and
                  revoke the old one.
                </p>
              </fieldset>
            )}
            {(() => {
              /*
                R20-06: one sentence for what this connection will be able to
                change, from the base choice and the ticked abilities together.
              */
              const changes = [
                ...(access === "edit" ? ["studies on your chart panes and your own scripts"] : []),
                ...(abilities ?? []).filter((a) => extra.includes(a.scope) && a.scope.endsWith(":write")).map((a) => a.label),
              ];
              const runs = (abilities ?? []).filter((a) => extra.includes(a.scope) && a.scope.endsWith(":run")).map((a) => a.label);
              return (
                <p className="mt-4 rounded-md border border-border px-3 py-2 text-[13px]" data-testid="ai-grant-summary" aria-live="polite">
                  {changes.length === 0
                    ? "This connection will only look: it cannot change anything."
                    : `This connection will be able to change: ${changes.join(", ")}.`}
                  {runs.length > 0 && ` It may also: ${runs.join(", ")}.`}
                </p>
              );
            })()}
            <div className="mt-4">
              {askWith === "code" && (
                <OneTimeCodeInput id="ai-code" label="6-digit code from your authenticator app" value={code}
                  onChange={setCode} disabled={busy} onComplete={(c) => { if (name.trim()) void create(c); }} />
              )}
              {askWith === "none" && (
                <p className="text-[13px] text-ink-muted" data-testid="ai-needs-2fa">
                  This account signs in only through Google or GitHub, so it has no password or code to confirm a new
                  connection with. Turn on two-factor sign-in above first. A connection key works for 90 days, so it
                  is only made after a fresh confirmation.
                </p>
              )}
              {askWith === "password" && (
                <>
                  <label className="block text-[13px] text-ink-muted" htmlFor="ai-password">Your password, to confirm</label>
                  <TextInput id="ai-password" type="password" autoComplete="current-password" value={password}
                    onChange={(e) => setPassword(e.target.value)} className="mt-1.5 block w-full" />
                </>
              )}
            </div>
            <div className="mt-4">
              <Button type="submit" variant="primary" disabled={busy || !ready}>{busy ? "Creating…" : "Create connection"}</Button>
            </div>
            <p className="mt-2 text-[12px] text-ink-faint">
              A connection lasts 90 days. Signing out everywhere, or changing your password, disconnects every app.
            </p>
          </form>
        )}

        {message && (
          <p role={message.ok ? "status" : "alert"} className={`mt-3 text-[13px] ${message.ok ? "text-up" : "text-down"}`}>
            {message.text}
          </p>
        )}

        <h3 className="mt-6 text-[13px] font-medium">Your connections</h3>
        {list === null ? (
          <p className="mt-2 text-[13px] text-ink-faint">Loading…</p>
        ) : list.length === 0 ? (
          <p className="mt-2 text-[13px] text-ink-faint">No apps are connected.</p>
        ) : (
          <ul className="mt-2 divide-y divide-border rounded-md border border-border">
            {list.map((c) => (
              <li key={c.id} className="p-3 text-[13px]">
                {renaming?.id === c.id ? (
                  <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void rename(); }}>
                    <TextInput aria-label="New name" value={renaming.name} maxLength={60}
                      onChange={(e) => setRenaming({ id: c.id, name: e.target.value })} />
                    <Button type="submit" disabled={busy || !renaming.name.trim()}>Save</Button>
                    <Button type="button" onClick={() => setRenaming(null)}>Cancel</Button>
                  </form>
                ) : (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium">{c.name}</span>
                    <span className="text-ink-faint">
                      {accessLabel(c.scopes, abilities)} · <span data-grant-effect={grantEffect(c.scopes)}
                        className={grantEffect(c.scopes) === "changes" ? "text-ink" : undefined}>{EFFECT_TEXT[grantEffect(c.scopes)]}</span>
                      {" "}· created {day(c.createdAt)} · {lastUsed(c.lastUsedAt)} · until {day(c.expiresAt)}
                    </span>
                    <span className="flex-1" />
                    <button type="button" className="text-ink-muted underline hover:text-ink"
                      onClick={() => setRenaming({ id: c.id, name: c.name })}>Rename</button>
                    {confirmRevoke === c.id ? (
                      <>
                        <Button variant="danger" disabled={busy} onClick={() => void revoke(c.id)}>Revoke now</Button>
                        <Button onClick={() => setConfirmRevoke(null)}>Keep</Button>
                      </>
                    ) : (
                      <button type="button" className="text-down underline" onClick={() => setConfirmRevoke(c.id)}>Revoke</button>
                    )}
                  </div>
                )}
                {STATUS_TEXT[c.status] && <p className="mt-1 text-[12px] text-down">{STATUS_TEXT[c.status]}</p>}
                <details className="mt-1 text-[12px] text-ink-faint">
                  <summary className="cursor-pointer hover:text-ink">Exact permissions</summary>
                  <p className="mt-1 break-words">{c.scopes.join(", ")}</p>
                </details>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
