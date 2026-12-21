"use client";
/**
 * OWNER17:CMP-08 — Research → Computers: the account's own computers that run
 * its research. Every account has it, the same way (no tiers).
 *
 * Connect: a name and a fresh confirmation (the server asks for the
 * authenticator code or the password, as for an AI connection); the key is
 * shown ONCE, with the exact steps to save it in a private file (0600), try the
 * runner, and install it as a user service that keeps working with no browser
 * page open. The key lives only in this component's state until "Done".
 *
 * List: online (reported in the last 45 s) or last seen, the engine check,
 * the runner's version, what it holds now and has finished, its last CPU/RAM
 * sample with its age; Disconnect (its key stops working at once and what it
 * held goes back to the queue).
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError, computersApi, type Computer, type ComputerEnrolled } from "@/lib/api";
import { Button, Card, CardHeader, Disclosure, Section, TextInput } from "@/components/ui";
import { OneTimeCodeInput } from "@/components/OneTimeCodeInput";
import { Code } from "@/app/profile/ConnectedApps";
import { ago, pressureSource, sampleWords } from "@/components/research/SearchActivityPanel";
import { startVisiblePolling } from "@/lib/visiblePolling";

const TOKEN_FILE = "$HOME/.trading-scene/device-token";
const POLL_MS = 15_000;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** The address a computer calls: this page's own (the site forwards /api to the server). */
function siteUrl(): string {
  return typeof window === "undefined" ? "https://your-trading-scene-address" : window.location.origin;
}

/** The runner accepts https, or http only on the same computer (it refuses to send its key in clear text). */
export function urlUsable(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname));
  } catch { return false; }
}

/**
 * R25: one state per computer, in the words the Computer Helper guide uses
 * (docs/COMPUTE_HELPER.md): busy, idle, incompatible, offline, never connected,
 * key expired, signed out. ("disconnected" stays mapped for a list that names a
 * revoked computer, but Research → Computers drops one when it is disconnected.) "Incompatible" wins over online/offline: the Platform refuses
 * its claims until it is updated (its helper exits), whatever it last reported.
 */
export type ComputerState = "busy" | "idle" | "incompatible" | "offline" | "never" | "disconnected" | "expired" | "ended";

export function computerState(c: Computer): ComputerState {
  if (c.status === "expired") return "expired";
  if (c.status === "ended") return "ended";
  if (c.status === "disconnected") return "disconnected";
  if (c.engineMatch === false) return "incompatible";
  if (c.online) return c.running > 0 ? "busy" : "idle";
  return c.lastSeenAt ? "offline" : "never";
}

export function computerStatus(c: Computer, nowMs: number): string {
  switch (computerState(c)) {
    case "expired": return "key expired — connect it again";
    case "ended": return "disconnected: you signed out everywhere or changed your password";
    case "disconnected": return "disconnected";
    case "incompatible": return "incompatible — different engine version; update Trading Scene on it";
    case "busy": return `busy · running ${c.running}`;
    case "idle": return "idle · online, waiting for research";
    case "offline": return `offline · last seen ${ago(c.lastSeenAt!, nowMs)}`;
    case "never": return "never connected yet";
  }
}

const STATE_TONE: Record<ComputerState, string> = {
  busy: "text-up", idle: "text-up", incompatible: "text-down", offline: "text-ink-faint", never: "text-ink-faint",
  disconnected: "text-ink-faint", expired: "text-down", ended: "text-ink-faint",
};

function Enrolled({ created, onDone }: { created: ComputerEnrolled; onDone: () => void }) {
  const url = siteUrl();
  const usable = urlUsable(url);
  return (
    <div className="mt-4 rounded-md border border-border p-3" data-computer-enrolled>
      <p className="text-[14px] font-medium">“{created.device.name}” is ready. Copy its key now — it is shown only once.</p>
      <Code label="Computer key">{created.token}</Code>

      <p className="mt-4 text-[13px] font-medium">1. On that computer, save the key in a private file</p>
      <p className="text-[12px] text-ink-faint">Copy the key above, then run this in Terminal. Only you can read the file (chmod 600).</p>
      <Code label="Save the key">{`(umask 077; mkdir -p "$HOME/.trading-scene" && pbpaste > "${TOKEN_FILE}")`}</Code>
      <p className="text-[12px] text-ink-faint">Not on a Mac? Paste the key into that file with an editor, then run chmod 600 on it.</p>

      <p className="mt-4 text-[13px] font-medium">2. Try it — from the platform/backend folder of your Trading Scene checkout on that computer</p>
      {!usable && (
        <p className="text-[12px] text-down" data-computer-url-warning>
          This page is open at {url}. A computer sends its key only over https, or over http to its own address
          (127.0.0.1). Use this site&apos;s https address in the commands below.
        </p>
      )}
      <Code label="Run it once">{`TRADING_SCENE_URL=${url} TRADING_SCENE_DEVICE_TOKEN_FILE="${TOKEN_FILE}" npm run compute-device`}</Code>
      <p className="text-[12px] text-ink-faint">It shows here as online within a minute. Stop it with Ctrl-C: a run in progress gets 10 s to finish, otherwise it goes back to the queue.</p>

      <p className="mt-4 text-[13px] font-medium">3. Keep it working with no browser or Terminal open (a service for your user only)</p>
      <Code label="Install as a service">{`../scripts/compute-device-service.sh install --url ${url} --token-file "${TOKEN_FILE}"`}</Code>
      <p className="text-[12px] text-ink-faint">
        macOS: a launch agent that starts at login. Linux or WSL: a systemd user service. Later: the same script with
        {" "}<code>status</code>, <code>stop</code>, <code>start</code> or <code>uninstall</code>. Windows without WSL is not supported yet.
      </p>
      <div className="mt-3"><Button variant="primary" onClick={onDone}>Done — I saved the key</Button></div>
    </div>
  );
}

export function ComputersPanel() {
  const [list, setList] = useState<{ mode: "local" | "devices"; limit: number; devices: Computer[]; engine?: string } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [name, setName] = useState("My Mac");
  const [askWith, setAskWith] = useState<"code" | "password" | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [created, setCreated] = useState<ComputerEnrolled | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    try { setList(await computersApi.list()); setLoadErr(null); setNowMs(Date.now()); }
    catch (e) { setLoadErr((e as Error).message); }
  }, []);
  useEffect(() => {
    void load();
    return startVisiblePolling(() => void load(), POLL_MS);
  }, [load]);

  const enroll = async (withCode = code): Promise<void> => {
    if (busy || !name.trim()) return;
    setBusy(true); setMessage(null);
    try {
      const credential = askWith === "code" ? { code: withCode } : askWith === "password" ? { password } : undefined;
      setCreated(await computersApi.enroll(name.trim(), credential));
      setCode(""); setPassword(""); setAskWith(null);
      await load();
    } catch (e) {
      // The server decides which confirmation it wants; follow it.
      if (e instanceof ApiError && e.method) {
        const first = askWith === null;
        setAskWith(e.method === "totp" ? "code" : "password");
        if (!first) setMessage({ ok: false, text: e.message });
      } else {
        setMessage({ ok: false, text: (e as Error).message });
      }
      setCode("");
    }
    setBusy(false);
  };

  const remove = async (id: string): Promise<void> => {
    setBusy(true); setMessage(null);
    try {
      const r = await computersApi.disconnect(id);
      setConfirmRemove(null); await load();
      setMessage({ ok: true, text: `Disconnected. Its key stops working at once${r.released ? `; ${r.released} run${r.released === 1 ? "" : "s"} it held went back to the queue` : ""}.` });
    } catch (e) { setMessage({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };

  const full = list ? list.devices.filter((d) => d.authorized).length >= list.limit : false;
  /*
   * R25: the account's computers are the subject (a Section, left); connecting one is the side
   * panel's job (right), not a form stacked above an empty "Connected" line.
   */
  return (
    <div className="space-y-4" data-computers-panel>
      <div className="max-w-[110ch] space-y-1.5 text-[13.5px] text-ink-muted">
        {/* R22-05: where research recipes run depends on this server's mode (COMPUTE_EXECUTION), read from the list. */}
        {list && (<>
          <p data-computers-mode={list.mode}>
            {list.mode === "devices"
              ? "This site does not run research itself. Research recipes also run on your own connected computers, on the "
                + "Research service there and with that computer's own saved prices. Until one of your computers is online, "
                + "your runs wait (they are never sent anywhere else)."
              : "This Trading Scene runs research on the computer it is installed on. Computers you connect here also take "
                + "your backtests, searches and Stress analyses; research recipes run on the installation computer."}
          </p>
          {list.engine && (
            <p className="mt-1 text-[12px] text-ink-faint" data-computers-engine>
              Engine on this site: <code>{list.engine}</code>. A computer prints its own engine when it starts
              (the &ldquo;computer started&rdquo; line); if they differ it shows as incompatible here until you update it.
            </p>
          )}
        </>)}
        {/* R24 F: the full rule is reference, one click away. */}
        <Disclosure summary="How a connected computer works">
          <p className="text-[13px] text-ink-muted">
            Backtests, settings searches (built-in strategies and Pine) and Stress analyses run on computers you connect to
            your account — they call this site, open no port, and can only run your research: never place orders, see
            exchange keys or another person&apos;s work.
          </p>
        </Disclosure>
      </div>
      <div className="grid items-start gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Section title="Your computers" flush count={list ? `${list.devices.length} of ${list.limit}` : undefined}>

        {loadErr ? (
          <p role="alert" className="py-3 text-[13px] text-down">Could not read your computers: {loadErr}</p>
        ) : list === null ? (
          <p className="py-3 text-[13px] text-ink-faint">Loading…</p>
        ) : list.devices.length === 0 ? (
          <div className="py-6">
            <p className="text-[15px] font-semibold text-ink">No computer is connected.</p>
            <p className="mt-1 max-w-[60ch] text-[13.5px] text-ink-muted">Connect one on the right. It runs only your research — never orders, exchange keys or anyone else&apos;s work.</p>
          </div>
        ) : (
          <ul className="divide-y divide-border border-b border-border">
            {list.devices.map((c) => (
              <li key={c.id} className="px-1 py-3 text-[14px]" data-computer={c.name}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium">{c.name}</span>
                  <span data-computer-status data-computer-state={computerState(c)} className={STATE_TONE[computerState(c)]}>{computerStatus(c, nowMs)}</span>
                  <span className="flex-1" />
                  {confirmRemove === c.id ? (
                    <>
                      <Button variant="danger" disabled={busy} onClick={() => void remove(c.id)}>Disconnect now</Button>
                      <Button onClick={() => setConfirmRemove(null)}>Keep</Button>
                    </>
                  ) : (
                    <button type="button" className="text-down underline" onClick={() => setConfirmRemove(c.id)}
                      aria-label={`Disconnect ${c.name}`}>Disconnect</button>
                  )}
                </div>
                <p className="mt-1 text-[12.5px] text-ink-faint">
                  {c.running > 0 ? `running ${c.running} now` : "running nothing now"}
                  {` · ${c.finished} finished`}
                  {c.engineMatch === false && <span className="text-down"> · engine differs from this site&apos;s</span>}
                  {c.engineMatch === true && c.pineMatch === false
                    && <span className="text-down" data-computer-pine-differs> · Pine engine differs (native runs only) — update Trading Scene on it</span>}
                  {c.engineMatch === true && c.pineMatch !== false && " · engine matches"}
                  {c.runner && ` · ${c.runner}`}
                  {` · connected ${day(c.createdAt)} · key until ${day(c.expiresAt)}`}
                </p>
                {c.online && c.sample && c.reportedAt && (
                  <p className="mt-0.5 text-[12.5px] text-ink-faint" data-computer-sample title={pressureSource(c.sample)}>
                    {sampleWords(c.sample)} · measured {ago(c.reportedAt, nowMs)}
                    {c.sample.memPressure === "critical" && <span className="text-down"> · taking no new runs until its memory pressure eases</span>}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        </Section>
        <Card>
          <CardHeader title={created ? "Finish connecting" : "Connect a computer"} />
          <div className="p-4">
        {created ? (
          <Enrolled created={created} onDone={() => setCreated(null)} />
        ) : (
          <form className="" onSubmit={(e) => { e.preventDefault(); void enroll(); }}>
            <label className="block text-[13px] text-ink-muted" htmlFor="computer-name">Name of the computer</label>
            <TextInput id="computer-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} className="mt-1.5 block w-full" />
            {askWith === "code" && (
              <div className="mt-3">
                <OneTimeCodeInput id="computer-code" label="6-digit code from your authenticator app" value={code}
                  onChange={setCode} disabled={busy} onComplete={(c) => void enroll(c)} />
              </div>
            )}
            {askWith === "password" && (
              <div className="mt-3">
                <label className="block text-[13px] text-ink-muted" htmlFor="computer-password">Your password, to confirm</label>
                <TextInput id="computer-password" type="password" autoComplete="current-password" value={password}
                  onChange={(e) => setPassword(e.target.value)} className="mt-1.5 block w-full" />
              </div>
            )}
            <div className="mt-3">
              <Button type="submit" variant="primary" disabled={busy || !name.trim() || full
                || (askWith === "code" && code.length !== 6) || (askWith === "password" && !password)}>
                {busy ? "Connecting…" : askWith ? "Confirm and connect" : "Connect a computer"}
              </Button>
            </div>
            <p className="mt-2 text-[12px] text-ink-faint">
              A computer&apos;s key lasts 90 days and needs a fresh confirmation to create.
              {list && ` Up to ${list.limit} computers per account; AI connections are counted separately.`}
            </p>
          </form>
        )}

        {message && (
          <p role={message.ok ? "status" : "alert"} className={`mt-3 text-[13px] ${message.ok ? "text-up" : "text-down"}`}>{message.text}</p>
        )}

          </div>
        </Card>
      </div>
    </div>
  );
}
