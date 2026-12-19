/**
 * Whose browser storage is this? (X-04)
 *
 * The chart keeps a great deal in `localStorage` — layouts, drawings, applied
 * studies with their full Pine source, watchlist notes and flags, templates,
 * favourites, recents — under ~40 keys written by ~30 modules. None of those
 * keys name an account, and on a shared computer the next person to sign in
 * used to open the previous person's chart, scripts and notes, and could have
 * them uploaded into their own account by the first sync.
 *
 * Renaming every key at every call site would touch the chart engine itself
 * and every store. Instead the LIVE keys always belong to exactly one account,
 * recorded in `ts.account.owner`, and another account's data at rest is kept
 * under its own namespace, `ts.acct.<account id>.<key>`, until that same
 * account signs in again. Nothing is deleted on sign-out: the owner's unsynced
 * work is preserved, and only the owner gets it back.
 *
 * ── The owner marker ───────────────────────────────────────────────────────
 *
 *   `<account id>`              the live keys are that account's
 *   `pending`                   written since boot by a page whose session has
 *                               not answered; they belong to the first answer
 *   `signed-out:<bucket>`       the account signed out (or its session ended);
 *                               anything written live since is its leftovers
 *   `restore:<id>`              (transient) reload, then bring `<id>`'s data back
 *   `switch:<from>:<to>`        (transient) reload, put the live keys away under
 *                               `<from>`, then bring `<to>`'s back
 *   absent                      storage from before accounts existed
 *
 * Every move between namespaces happens in `bootAccountStorage`, which runs
 * synchronously when the page's code is evaluated — before any component has
 * read storage. When the session answer shows that the live keys are someone
 * else's, the page records the move and RELOADS; it never swaps storage under
 * components that have already read it, because their in-memory copy would be
 * written straight back.
 *
 * ── Storage from before accounts ───────────────────────────────────────────
 *
 * Keys found with no marker at all were written before accounts existed
 * (de947c8 introduced accounts and the marker together). The only person who
 * could write them then was the administrator — the account with the fixed
 * id below, which the old admin cookie maps to and which an instance without
 * sign-in runs as. They are put away under `legacy` and given back to that
 * account only; anyone else signing in starts clean, and `legacy` stays
 * quarantined. Keys of unknown provenance (`pending` data whose session then
 * answered "nobody") go to `unknown`, which is never given to anyone.
 */

export const OWNER_KEY = "ts.account.owner";
const VAULT_PREFIX = "ts.acct.";
export const LEGACY_BUCKET = "legacy";
export const UNKNOWN_BUCKET = "unknown";
const PENDING = "pending";

/** `users.ADMIN_USER_ID` on the backend: the original administrator. */
export const ORIGINAL_ADMIN_ID = "00000000-0000-4000-8000-000000000001";

/** Keys this app writes. Anything else on the origin is not ours to move. */
const APP_PREFIXES = ["tv.", "tv-", "srtrend.", "ts.", "trading-scene-", "optimizer-"];

/**
 * App keys that describe the DEVICE, not the person: they stay for everyone.
 * `trading-scene-bot-appearance` is the retired Classic Bot colours choice
 * (owner decision 10): never vaulted, removed by the Bot pages on a visit.
 */
const DEVICE_KEYS = new Set(["trading-scene-bot-appearance"]);

/**
 * Whether `key` holds account data that must not be seen by another account.
 *
 * Display preferences (anything with "theme" in its name, the retired Bot
 * appearance key) stay with the device, as they always have. Keys this app did not write
 * are left exactly where they are.
 */
export function isAccountScopedKey(key: string): boolean {
  if (key === OWNER_KEY || key.startsWith(VAULT_PREFIX)) return false;
  if (DEVICE_KEYS.has(key) || key.toLowerCase().includes("theme")) return false;
  return APP_PREFIXES.some((p) => key.startsWith(p));
}

export function vaultKey(bucket: string, key: string): string {
  return `${VAULT_PREFIX}${bucket}.${key}`;
}

type Marker =
  | { kind: "user"; id: string }
  | { kind: "pending" }
  | { kind: "signed-out"; bucket: string }
  | { kind: "restore"; to: string }
  | { kind: "switch"; from: string; to: string };

function parseMarker(raw: string): Marker {
  if (raw === PENDING) return { kind: "pending" };
  if (raw.startsWith("signed-out:")) return { kind: "signed-out", bucket: raw.slice(11) || UNKNOWN_BUCKET };
  if (raw.startsWith("restore:")) return { kind: "restore", to: raw.slice(8) };
  if (raw.startsWith("switch:")) {
    const [from, to] = raw.slice(7).split(":");
    return { kind: "switch", from: from || UNKNOWN_BUCKET, to: to ?? "" };
  }
  return { kind: "user", id: raw };
}

function local(): Storage | null {
  if (typeof window === "undefined") return null;
  try { return window.localStorage; } catch { return null; }
}

function keysOf(s: Storage): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; i < s.length; i += 1) {
      const k = s.key(i);
      if (k !== null) out.push(k);
    }
  } catch { /* storage refused mid-read */ }
  return out;
}

function liveAccountKeys(s: Storage): string[] {
  return keysOf(s).filter(isAccountScopedKey);
}

function bucketKeys(s: Storage, bucket: string): string[] {
  const prefix = vaultKey(bucket, "");
  return keysOf(s).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
}

/**
 * Move one value. Removed first, then written, so a nearly full origin has
 * the room: the copy is the same size plus a short prefix.
 */
function move(s: Storage, from: string, to: string): void {
  try {
    const value = s.getItem(from);
    if (value === null) return;
    s.removeItem(from);
    s.setItem(to, value);
  } catch { /* quota or refusal: the value is not left where another account reads it */ }
}

/** Put every live account key away under `bucket`; newer live values win. */
function stash(s: Storage, bucket: string): void {
  for (const key of liveAccountKeys(s)) move(s, key, vaultKey(bucket, key));
}

/** Bring `bucket` back to the live keys; the stored values win. */
function unstash(s: Storage, bucket: string): void {
  for (const key of bucketKeys(s, bucket)) move(s, vaultKey(bucket, key), key);
}

function bucketsFor(id: string): string[] {
  // `legacy` first, so the account's own namespaced data wins over it.
  return id === ORIGINAL_ADMIN_ID ? [LEGACY_BUCKET, id] : [id];
}

function restorable(s: Storage, id: string): boolean {
  return bucketsFor(id).some((b) => bucketKeys(s, b).length > 0);
}

function restore(s: Storage, id: string): void {
  for (const b of bucketsFor(id)) unstash(s, b);
}

function setMarker(s: Storage, value: string): boolean {
  try { s.setItem(OWNER_KEY, value); return s.getItem(OWNER_KEY) === value; } catch { return false; }
}

/** The marker as stored, or `null` if there is none or storage is unavailable. */
export function readOwnerMarker(): string | null {
  const s = local();
  if (!s) return null;
  try { return s.getItem(OWNER_KEY); } catch { return null; }
}

/** Record `id` as the owner of storage that has no owner marker at all. */
export function claimOwnerMarker(id: string): boolean {
  const s = local();
  if (!s) return true;
  try { if (s.getItem(OWNER_KEY) !== null) return s.getItem(OWNER_KEY) === id; } catch { return false; }
  return setMarker(s, id);
}

/** Whether this browser will keep anything at all (a private window may not). */
export function storageAvailable(): boolean {
  return local() !== null;
}

/**
 * Carry out what the previous page decided, before anything reads storage.
 *
 * Called once when `lib/session` is first evaluated, and by tests.
 */
export function bootAccountStorage(): void {
  const s = local();
  if (!s) return;
  let raw: string | null;
  try { raw = s.getItem(OWNER_KEY); } catch { return; }
  if (raw === null) {
    if (liveAccountKeys(s).length > 0) stash(s, LEGACY_BUCKET);
    setMarker(s, PENDING);
    return;
  }
  const m = parseMarker(raw);
  if (m.kind === "signed-out") {
    // Written after the sign-out, by a tab of the account that left.
    stash(s, m.bucket);
  } else if (m.kind === "restore") {
    restore(s, m.to);
    setMarker(s, m.to);
  } else if (m.kind === "switch") {
    stash(s, m.from);
    restore(s, m.to);
    setMarker(s, m.to);
  }
}

/** What the session answer means for this page's storage. */
export type Settlement =
  /** The live keys are this account's; sync may read and upload them. */
  | { outcome: "ready"; id: string }
  /** The live keys are another account's: the page must reload first. */
  | { outcome: "reload" }
  /** Nobody is signed in, or this page holds no account's data. */
  | { outcome: "none" };

/**
 * Decide, from the session answer, whose the live keys are.
 *
 * `id` is the signed-in account, or `null` when the server answered that
 * nobody is. Not called for a read that failed — that answers nothing.
 * `signInPage`: the sign-in and sign-up pages hold no chart. There, data
 * whose account is no longer signed in is put away; the signed-in account's
 * own data is left live, and is put away only when someone actually signs in
 * (`stashBeforeSignIn`, from the form). Putting it away on every load of the
 * sign-in page made a second tab sitting on it fight the tab that had just
 * signed in: each reload of one undid the other's (F1).
 */
export function settleAccountStorage(id: string | null, signInPage: boolean): Settlement {
  const s = local();
  if (!s) return id ? { outcome: "ready", id } : { outcome: "none" };
  let raw: string | null;
  try { raw = s.getItem(OWNER_KEY); } catch { return id ? { outcome: "ready", id } : { outcome: "none" }; }
  // Absent after boot means storage was cleared since: whatever is there now
  // was written by this page, like `pending`.
  const m = parseMarker(raw ?? PENDING);
  if (m.kind === "restore" || m.kind === "switch") return { outcome: "reload" };

  if (signInPage && id !== null && m.kind === "user" && m.id === id) return { outcome: "none" };
  if (id === null || signInPage) {
    const owner = m.kind === "user" ? m.id
      : m.kind === "signed-out" ? m.bucket
      : id ?? UNKNOWN_BUCKET;
    if (m.kind !== "pending" || liveAccountKeys(s).length > 0 || id !== null) {
      stash(s, owner);
      setMarker(s, `signed-out:${owner}`);
    }
    return { outcome: "none" };
  }

  if (m.kind === "user") {
    if (m.id === id) return { outcome: "ready", id };
    return setMarker(s, `switch:${m.id}:${id}`) ? { outcome: "reload" } : { outcome: "none" };
  }
  // `pending` or `signed-out`: what is live now this page wrote, for `id`.
  if (restorable(s, id)) {
    return setMarker(s, `restore:${id}`) ? { outcome: "reload" } : { outcome: "none" };
  }
  return setMarker(s, id) ? { outcome: "ready", id } : { outcome: "none" };
}

/**
 * Someone is about to sign in from this page (the form is submitted, or a
 * provider button followed): whatever is live is put away under the account
 * it belongs to BEFORE the new session cookie exists, so the next page can
 * never open, read or upload it as the new account's — whoever signs in, and
 * even if this page's own session read failed. The owner gets it back on its
 * next sign-in here, exactly as after a sign-out. Repeating it is harmless.
 *
 * A reload another tab has already recorded (`restore`, `switch`) is left for
 * that reload to carry out.
 */
export function stashBeforeSignIn(): void {
  clearTabStorage();
  const s = local();
  if (!s) return;
  let raw: string | null;
  try { raw = s.getItem(OWNER_KEY); } catch { return; }
  const m = parseMarker(raw ?? PENDING);
  if (m.kind === "restore" || m.kind === "switch") return;
  if (m.kind === "pending" && liveAccountKeys(s).length === 0) return;
  const owner = m.kind === "user" ? m.id : m.kind === "signed-out" ? m.bucket : UNKNOWN_BUCKET;
  stash(s, owner);
  setMarker(s, `signed-out:${owner}`);
}

/**
 * Another tab changed the owner marker: must this tab reload?
 *
 * A tab whose live keys are still its account's has nothing to do. Every
 * other app page may hold another account's state in memory and reloads
 * rather than write it back. The sign-in pages hold none, and never reload
 * for it: their reload is what fed the two-tab loop (F1).
 */
export function ownerChangeNeedsReload(tab: { signInPage: boolean; readyFor: string | null }): boolean {
  if (tab.signInPage) return false;
  return !(tab.readyFor !== null && readOwnerMarker() === tab.readyFor);
}

/** sessionStorage is per tab, and survives the redirect to sign-in. */
function clearTabStorage(): void {
  if (typeof window === "undefined") return;
  let s: Storage;
  try { s = window.sessionStorage; } catch { return; }
  for (const key of keysOf(s)) {
    if (isAccountScopedKey(key)) { try { s.removeItem(key); } catch { /* refused */ } }
  }
}

/**
 * Signing out: the account's data is put away under its own name, so the next
 * person to sign in on this browser starts clean and the owner gets it back.
 */
export function stashOnSignOut(id: string | null): void {
  clearTabStorage();
  const s = local();
  if (!s) return;
  let raw: string | null = null;
  try { raw = s.getItem(OWNER_KEY); } catch { /* unreadable */ }
  const m = raw === null ? null : parseMarker(raw);
  const bucket = m?.kind === "user" ? m.id : id ?? UNKNOWN_BUCKET;
  stash(s, bucket);
  setMarker(s, `signed-out:${bucket}`);
}

/**
 * After this account is deleted (OD-6): its live data and its namespace go,
 * and nobody else's. Display preferences are kept.
 */
export function forgetAccountData(id: string | null): void {
  clearTabStorage();
  const s = local();
  if (!s) return;
  for (const key of liveAccountKeys(s)) { try { s.removeItem(key); } catch { /* refused */ } }
  if (id) for (const key of bucketKeys(s, id)) { try { s.removeItem(vaultKey(id, key)); } catch { /* refused */ } }
  // Not removed: a write still on its way out of this page (a `pagehide`
  // save) would then look like pre-accounts data and go to the original
  // administrator. Under this marker it is put away for nobody (F4).
  setMarker(s, `signed-out:${UNKNOWN_BUCKET}`);
}
