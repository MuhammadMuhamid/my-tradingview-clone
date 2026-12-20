"use client";
/**
 * The signed-in account, read once per page load and shared.
 *
 * `/api/auth/me` answers who is signed in, their role, whether they have
 * finished onboarding, and which ways in this instance offers (Google,
 * sign-ups). Every reader shares one request; `refreshSession` re-reads after
 * a profile change.
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  ORIGINAL_ADMIN_ID, OWNER_KEY, bootAccountStorage, claimOwnerMarker, forgetAccountData, ownerChangeNeedsReload,
  readOwnerMarker, settleAccountStorage, stashOnSignOut, storageAvailable,
} from "@/lib/accountStorage";

export interface SessionUser {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  role: "admin" | "user";
  /** The main administrator (OWNER_EMAIL). The Members page it used is retired. */
  owner?: boolean;
  onboarded: boolean;
  hasPassword: boolean;
  passwordManagedByServer: boolean;
  googleLinked: boolean;
  githubLinked: boolean;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  /** Email verified and two-factor on: what money features will ask for. */
  moneyFeaturesUnlocked: boolean;
  createdAt: string;
}

export interface SessionState {
  authenticated: boolean;
  authEnabled: boolean;
  user: SessionUser | null;
  /** `invitations`: new accounts need an invitation code and Google (OWNER17:INVITE-01, ALLOW_SIGNUPS=invite). */
  providers: { google: boolean; github: boolean; signups: boolean; email: boolean; invitations?: boolean };
  /**
   * True when `/api/auth/me` did not answer: a network failure or a non-2xx.
   *
   * Recorded rather than folded into "signed out" or "administrator", because
   * neither is known. The screen offers nothing role-specific for it and says
   * the account could not be checked (`roleOf` → "unreadable").
   */
  readFailed?: boolean;
}

/** What a read that did not answer leaves us with: no account, and that it failed. */
const UNREAD: SessionState = {
  authenticated: false, authEnabled: true, user: null, providers: { google: false, github: false, signups: true, email: false, invitations: false },
  readFailed: true,
};

/*
 * A failed read must recover without anyone asking. An administrator whose
 * chart loaded during a backend restart otherwise lost the Trade ticket and
 * their positions until they found Retry in a menu, long after the server was
 * back. The read is repeated, backing off, and at once when the browser comes
 * back online; a read that answers ends it.
 */
const READ_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;

function cancelReadRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  if (typeof window !== "undefined") window.removeEventListener("online", retryReadNow);
}

function retryReadNow(): void {
  void refreshSession();
}

function scheduleReadRetry(): void {
  if (typeof window === "undefined" || retryTimer !== null) return;
  const delay = READ_RETRY_DELAYS_MS[Math.min(retryAttempt, READ_RETRY_DELAYS_MS.length - 1)]!;
  retryAttempt += 1;
  retryTimer = setTimeout(retryReadNow, delay);
  (retryTimer as { unref?: () => void }).unref?.();
  window.addEventListener("online", retryReadNow);
}

let pending: Promise<SessionState> | null = null;
let current: SessionState | null = null;
/**
 * What `useSession` shows: moves only when listeners are told, so a refresh in
 * flight (`current` cleared) keeps the last answer on screen, as each hook's
 * own state used to.
 */
let published: SessionState | null = null;
const listeners = new Set<(s: SessionState) => void>();

async function fetchSession(): Promise<SessionState> {
  try {
    const res = await fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return UNREAD;
    const body = await res.json() as Partial<SessionState>;
    return {
      authenticated: !!body.authenticated,
      authEnabled: body.authEnabled !== false,
      user: body.user ?? null,
      providers: {
        google: !!body.providers?.google, github: !!body.providers?.github, signups: body.providers?.signups !== false,
        email: !!body.providers?.email, invitations: !!body.providers?.invitations,
      },
    };
  } catch {
    return UNREAD;
  }
}

/** Pages a signed-out reader is meant to be on; never redirected away from. */
const SIGN_IN_PAGES = new Set(["/login", "/signup"]);

/**
 * Send the reader to sign in, carrying where they were.
 *
 * Shared with `lib/api.ts`: an expired session is recoverable, and both a 401
 * from any request and a session read that answers "not signed in" end here. Never during SSR, never
 * for the auth endpoints themselves (a wrong password is a 401 the form must
 * show), and never from the sign-in pages, which would loop.
 */
export function redirectToSignIn(path = ""): void {
  if (typeof window === "undefined") return;
  if (path.startsWith("/api/auth/")) return;
  const here = window.location.pathname;
  if (SIGN_IN_PAGES.has(here)) return;
  const next = encodeURIComponent(here + window.location.search);
  window.location.href = `/login?next=${next}`;
}

export function loadSession(): Promise<SessionState> {
  if (current) return Promise.resolve(current);
  pending ??= fetchSession().then((s) => {
    current = s;
    published = s;
    pending = null;
    settleStorage(s);
    listeners.forEach((fn) => fn(s));
    if (s.readFailed) scheduleReadRetry();
    else retryAttempt = 0;
    /*
     * The server ANSWERED, and said nobody is signed in: the cookie the proxy
     * let through no longer verifies (expired, or signed out elsewhere). That
     * used to read as the administrator — `user` is null, so it was not "an
     * ordinary account" — and the page drew the owner's controls for a reader
     * with no session at all. It is a way back to sign-in instead.
     */
    if (!s.readFailed && s.authEnabled && !s.authenticated) redirectToSignIn();
    return s;
  });
  return pending;
}

export async function refreshSession(): Promise<SessionState> {
  cancelReadRetry();
  current = null;
  return loadSession();
}

/** Who is signed in; `null` while the first read is in flight. */
function subscribeSession(onChange: () => void): () => void {
  const listener = () => onChange();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/*
 * R22-01: the server never knows the account, so a HYDRATING render must not
 * either. `/bot` and `/journal` have a `loading.tsx`: their page is a Suspense
 * boundary React hydrates after the layout, whose own session read could land
 * first — and `useState(current)` then rendered the page where the server had
 * rendered "Checking your account…" (an intermittent hydration mismatch). The
 * server snapshot (null) is what hydration renders; a client navigation, which
 * does not hydrate, still opens on the known account without a flash.
 */
export function useSession(): SessionState | null {
  const state = useSyncExternalStore(subscribeSession, () => published, () => null);
  useEffect(() => { void loadSession(); }, []);
  return state;
}

/**
 * What this account may be OFFERED: "admin", "user", "unknown" while the one
 * shared session read is still in flight, or "unreadable" when it could not be
 * checked.
 *
 * The backend is what enforces reach; this only decides what the screen
 * offers. "unknown" exists so that nothing is drawn as the administrator's —
 * and nothing is drawn as refused — before the answer is in: the server render
 * and the first client paint of a page used to show every admin control, and
 * an ordinary account watched them appear and then vanish. A caller renders a
 * neutral state for it (no admin controls, no restriction notice).
 *
 * "unreadable" is a read that did not answer (offline, a 5xx), or one that
 * answered "nobody is signed in" on an instance that has accounts. Either way
 * the account is not known, so — exactly as for "unknown" — nothing of the
 * administrator's is offered. This used to resolve to "admin" so the owner
 * could not be locked out of their own menu; the result was that an ordinary
 * account whose read failed was shown the owner's Trade ticket, Turn on, Sync
 * universe and the whole admin navigation. The owner's way back is a Retry
 * (`AccountPage`), not an assumption. An instance WITHOUT authentication is
 * still "admin": there is no other account it could be. `lib/api.ts`
 * `refusedForThisAccount` refuses locally only for a KNOWN ordinary account,
 * so an unreadable session's requests still reach the server, which answers.
 */
export type SessionRole = "admin" | "user" | "unknown" | "unreadable";

export function roleOf(s: SessionState | null): SessionRole {
  if (s === null) return "unknown";
  if (s.readFailed) return "unreadable";
  if (!s.authEnabled) return "admin";
  if (!s.authenticated || !s.user) return "unreadable";
  return s.user.role === "admin" ? "admin" : "user";
}

export function useSessionRole(): SessionRole {
  return roleOf(useSession());
}

/**
 * OWNER17:LANE-D: true once the account is known to hold the OPERATOR
 * capability (`role = 'admin'`): the installation-wide controls that are no
 * account's own — the screener's shared symbol list and settings, the shared
 * Shariah registry sync, the global health readout (inventory §3). Not a
 * product tier: every account has the same pages and its own data. False for
 * any other account, while the session is still being read, and when it could
 * not be read — so no installation-wide control is drawn for an account not
 * known to hold it.
 */
export function useIsOperator(): boolean {
  return useSessionRole() === "admin";
}

/**
 * OWNER17:LANE-D: whether this session is the installation owner account (the
 * built-in account everything from before accounts belongs to,
 * `ORIGINAL_ADMIN_ID`; an instance without accounts is that account). Owner
 * decisions keyed to it, not to a role: the Research repo's recipe
 * leaderboards and best settings, claiming ownerless automations, and the one
 * account that cannot be deleted. Mirrors `users.isInstallationOwner`.
 */
export function isInstallationOwner(s: SessionState | null): boolean {
  if (s === null || s.readFailed) return false;
  if (!s.authEnabled) return true;
  return s.user?.id === ORIGINAL_ADMIN_ID;
}

export function useIsInstallationOwner(): boolean {
  return isInstallationOwner(useSession());
}

/**
 * OWNER17 ACCT-C: true once the session is known to be a signed-in account —
 * every account trades its own (manual ticket, Automations, Positions &
 * Orders, trading overlays). False while the session is still being read or
 * could not be read, so nothing flashes before the answer.
 */
export function useCanTrade(): boolean {
  const role = useSessionRole();
  return role === "admin" || role === "user";
}

export async function signOut(everywhere = false): Promise<void> {
  const id = current?.user?.id ?? null;
  // While the session still answers: the device stops receiving this
  // account's alerts, and the server forgets it. Bounded, so a dead network
  // never keeps anyone signed in.
  try {
    const { releasePushOnSignOut } = await import("@/lib/push");
    await releasePushOnSignOut();
  } catch { /* push unavailable: nothing subscribed */ }
  await fetch(everywhere ? "/api/auth/logout-all" : "/api/auth/logout", {
    method: "POST", credentials: "same-origin",
  }).catch(() => undefined);
  cancelReadRetry();
  current = null;
  settled = null;
  // Put away, not deleted: the next account starts clean, and this one gets
  // its unsynced work back when it signs in here again.
  stashOnSignOut(id);
  window.location.href = "/login";
}

/*
 * ── Browser storage belongs to an ACCOUNT, not to a browser (X-04) ────────
 *
 * See `lib/accountStorage`. The live keys belong to one account; another
 * account's are kept under its own namespace. Moves happen when a page's code
 * is first evaluated — before any component reads storage — and a page whose
 * session answer shows that the live keys are someone else's reloads rather
 * than swapping storage under components that have already read it.
 */
let settled: { id: string | null; ready: boolean } | null = null;
let reloading = false;

/** At most a few automatic reloads per tab per half-minute: never a loop. */
const RELOAD_GUARD_KEY = "ts.account.reloads";
function reloadForAccount(): void {
  if (reloading || typeof window === "undefined") return;
  try {
    const now = Date.now();
    const raw = JSON.parse(window.sessionStorage.getItem(RELOAD_GUARD_KEY) ?? "null") as { n: number; t: number } | null;
    const recent = raw && now - raw.t < 30_000 ? raw : { n: 0, t: now };
    if (recent.n >= 3) return;
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, JSON.stringify({ n: recent.n + 1, t: recent.t }));
  } catch { /* no tab storage: the reload is still right */ }
  reloading = true;
  window.location.reload();
}

function settleStorage(s: SessionState): void {
  if (s.readFailed) return; // nothing is known; sync stays local
  const id = s.user?.id ?? (s.authEnabled ? null : ORIGINAL_ADMIN_ID);
  const onSignInPage = typeof window !== "undefined" && SIGN_IN_PAGES.has(window.location.pathname);
  const result = settleAccountStorage(s.authenticated || !s.authEnabled ? id : null, onSignInPage);
  if (result.outcome === "reload") {
    settled = { id, ready: false };
    reloadForAccount();
    return;
  }
  settled = result.outcome === "ready" ? { id: result.id, ready: true } : { id: null, ready: false };
}

/**
 * The account whose browser storage this page may read and upload, once the
 * session has answered: `null` when nobody is signed in or the session could
 * not be read (sync then stays local). Never resolves while the page is about
 * to reload for another account — nothing is read or sent in that window.
 */
export async function accountStorageOwner(): Promise<string | null> {
  await loadSession();
  if (reloading) return new Promise<never>(() => undefined);
  return settled?.ready ? settled.id : null;
}

/**
 * `accountStorageOwner` without waiting, once it is known: lets a save on its
 * way out (`pagehide`) go in the same task, exactly as it did before.
 */
export function settledAccountOwner(): string | null {
  return !reloading && settled?.ready ? settled.id : null;
}

/**
 * Whether `id` still owns this browser's storage — checked again after every
 * await, so a response for an account that has since signed out, or been
 * replaced in another tab, is neither stored nor uploaded.
 */
export function ownsAccountStorage(id: string | null): boolean {
  if (!id || reloading || !settled?.ready || settled.id !== id) return false;
  if (!storageAvailable()) return true;
  const marker = readOwnerMarker();
  // Storage wiped since this page settled (site data cleared): what is live
  // now, this page wrote — the same rule `settleAccountStorage` applies.
  if (marker === null) return claimOwnerMarker(id);
  return marker === id;
}

if (typeof window !== "undefined") {
  bootAccountStorage();
  // Another tab signed out, or signed in as someone else: this tab's memory
  // holds the old account's state, so it reloads rather than write it back.
  window.addEventListener("storage", (e) => {
    if (e.key !== OWNER_KEY && e.key !== null) return;
    // Not answered yet: that answer compares the marker itself.
    if (current === null) return;
    const readyFor = settled?.ready ? settled.id : null;
    if (!ownerChangeNeedsReload({ signInPage: SIGN_IN_PAGES.has(window.location.pathname), readyFor })) return;
    reloadForAccount();
  });
}

/**
 * After this account is deleted (OD-6): everything the app cached in this
 * browser for it goes too, the owner marker included, so nothing of it is left
 * for whoever uses the browser next. Display preferences (theme) are kept, and
 * other accounts' put-away data is not touched.
 */
export function forgetAccountStorage(): void {
  forgetAccountData(current?.user?.id ?? settled?.id ?? null);
  settled = null;
}

/** Initials for an avatar without a picture. */
export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0]![0]! + (parts.length > 1 ? parts[parts.length - 1]![0]! : "")).toUpperCase();
}

/** Forget the cached session — for tests, which render many accounts in one process. */
export function resetSessionForTests(): void {
  cancelReadRetry();
  retryAttempt = 0;
  current = null;
  published = null;
  pending = null;
  settled = null;
  reloading = false;
}
