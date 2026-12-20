"use client";
/**
 * Bringing browser-local chart state up to the server, once and safely.
 *
 * ── What this is for ───────────────────────────────────────────────────────
 *
 * Drawings and applied studies have always lived in `localStorage`. That is
 * fine for one machine and useless for two: the chart a trader set up at their
 * desk is not the chart they open on the laptop, and clearing site data loses
 * work that took real time to place. The server now holds both — but a user
 * already HAS local state, and the whole difficulty is moving it without
 * destroying anything on either side.
 *
 * ── The rules, and what each one prevents ──────────────────────────────────
 *
 * Every one of these exists because the obvious implementation gets it wrong:
 *
 *   A server row that already has content is never overwritten by local state
 *   that has not synced. Otherwise opening the laptop for the first time
 *   flattens the desk's chart with whatever the laptop happened to have.
 *
 *   Local data is never cleared because a fetch or a save failed. A failed
 *   sync must leave the user exactly as they were, including offline.
 *
 *   The import runs once per instrument and records that it ran. Otherwise
 *   deleting a drawing on one device and reloading resurrects it from that
 *   device's own untouched localStorage — a deletion that will not stay
 *   deleted is worse than no sync at all.
 *
 *   A write carries the version it last read. A stale write is refused and the
 *   server hands back what is actually stored; the client adopts that. This is
 *   the whole conflict rule, and it is one sentence on purpose.
 *
 * There is no CRDT and no merge. Two devices editing the same instrument at
 * the same second is not a case this product has; two devices editing it a
 * minute apart is, and last-adopted-then-written handles that correctly.
 */
import { api } from "@/lib/api";
import { loadDrawings, renderableDrawings, saveDrawings, type Drawing } from "@/lib/drawings";
import {
  loadStoredNative, saveStoredNative, unknownStoredNative, PRIMARY_SCOPE,
  type StoredNativeStudy,
} from "@/lib/native/storage";
import type { StoredIndicator as StoredPineStudy } from "@/lib/indicators";
import { accountStorageOwner, ownsAccountStorage, settledAccountOwner } from "@/lib/session";

/*
 * ── Whose state is being synced (X-04) ─────────────────────────────────────
 *
 * Nothing here reads browser storage or talks to the server until the session
 * has said whose browser storage this is (`accountStorageOwner`), and every
 * answer is checked again on arrival (`ownsAccountStorage`): a response that
 * lands after the account signed out — or after another tab signed in as
 * someone else — is neither written to storage nor followed by an upload.
 * Without that, a chart that read one account's drawings before the session
 * answered could import them into the next account's server rows.
 */
const STALE: SyncDecision = { action: "nothing", reason: "both-empty" };

/** Which instruments and panes have already been imported, per browser. */
const IMPORTED_KEY = "tv.chartState.imported.v1";

interface ImportLog {
  /** Instrument keys — `BINANCE:BTCUSDT` — that have been imported. */
  drawings?: string[];
  /** Pane scopes whose BUILT-IN studies have been imported. */
  panes?: string[];
  /** Pane scopes whose PINE studies have been imported. */
  pine?: string[];
}

function readImportLog(): ImportLog {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(IMPORTED_KEY);
    const parsed = raw ? (JSON.parse(raw) as ImportLog) : {};
    return {
      drawings: Array.isArray(parsed.drawings) ? parsed.drawings.map(String) : [],
      panes: Array.isArray(parsed.panes) ? parsed.panes.map(String) : [],
      pine: Array.isArray(parsed.pine) ? parsed.pine.map(String) : [],
    };
  } catch {
    // A corrupt log means "we do not know what has been imported". Treating
    // that as "nothing" is safe: an import that runs again still cannot
    // overwrite a populated server row.
    return {};
  }
}

type ImportKind = "drawings" | "panes" | "pine";

function noteImported(kind: ImportKind, id: string): void {
  if (typeof window === "undefined") return;
  const log = readImportLog();
  const list = new Set(log[kind] ?? []);
  list.add(id);
  try {
    window.localStorage.setItem(IMPORTED_KEY, JSON.stringify({ ...log, [kind]: [...list] }));
  } catch { /* quota: the import may run again, which is safe by construction */ }
}

export function hasImported(kind: ImportKind, id: string): boolean {
  return (readImportLog()[kind] ?? []).includes(id);
}

/** Reset the log. Exported for tests and for a deliberate "import again". */
export type { StoredPineStudy };

export function resetImportLog(): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.removeItem(IMPORTED_KEY); } catch { /* nothing to do */ }
}

// ── what each pane half last agreed with the server (MCPFIX-01 F2) ─────────

/*
 * Drawings know whether this device holds unsent work (page.tsx tracks it in
 * memory). The pane halves did not, so `decideSync` could not tell "the
 * server emptied this half" from "I removed everything, then added a study and
 * reloaded before it was sent" — and adopted the empty list over the user's
 * newest edit. So for each half this browser records, beside the local list,
 * the server version it last agreed with and a fingerprint of the list it
 * agreed on. On load: local differs from that fingerprint = dirty; the server
 * version is compared with the recorded one. `decideSync` already has the rule
 * (`push` when dirty on an unmoved server; otherwise the server wins).
 *
 * Under a `tv.` key, so it is account-scoped like every other chart key (X-04).
 */
const PANE_SEEN_KEY = "tv.chartState.paneSeen.v1";
type PaneHalf = "native" | "pine";
interface PaneSeen { v: number; h: string }

/** A short fingerprint of a list (FNV-1a over its JSON, plus its length). */
function fingerprint(list: readonly unknown[]): string {
  const text = JSON.stringify(list);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length}:${h.toString(36)}`;
}

function readPaneSeen(): Record<string, PaneSeen> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PANE_SEEN_KEY) ?? "{}") as Record<string, PaneSeen>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Record that this half of `scope` held `list` at server `version`. */
function notePaneSeen(scope: string, half: PaneHalf, version: number, list: readonly unknown[]): void {
  if (typeof window === "undefined") return;
  const all = readPaneSeen();
  all[`${half}:${scope}`] = { v: version, h: fingerprint(list) };
  try { window.localStorage.setItem(PANE_SEEN_KEY, JSON.stringify(all)); } catch { /* quota: legacy rule applies */ }
}

/*
 * ── Which version the LOCAL list was derived from (review R-A) ────────────
 *
 * The local list and the seen-record are shared by every tab of the browser.
 * A stale tab (still showing a study an MCP client has since undone) could
 * write its list locally AFTER a newer tab had agreed with the server; on the
 * next load that list looked like an unsent edit on an unmoved server and was
 * pushed over the undo. So whoever writes the local list also writes the
 * server version that list was based on, and only a list based on exactly
 * the version this browser last agreed on — which is also the server's
 * current one — counts as unsent work. Anything else: the server wins.
 */
const PANE_LOCAL_BASE_KEY = "tv.chartState.paneLocalBase.v1";

function readLocalBases(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PANE_LOCAL_BASE_KEY) ?? "{}") as Record<string, number>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Call beside every write of a pane half's LOCAL list: the version it was based on. */
export function notePaneLocalBase(scope: string, half: PaneHalf, base: number): void {
  if (typeof window === "undefined") return;
  const all = readLocalBases();
  all[`${half}:${scope}`] = base;
  try { window.localStorage.setItem(PANE_LOCAL_BASE_KEY, JSON.stringify(all)); } catch { /* quota: server wins */ }
}

/**
 * R23 S4: a pane half's LOCAL list was just replaced by something the user
 * chose (opening a saved layout), so it is unsent work on the version this
 * browser last agreed on — exactly what an edit in the pane itself records.
 * Without it the reload that follows an open read the opened layout's studies
 * as stale local state and adopted the server's previous list over them.
 */
export function notePaneLocalEdit(scope: string, half: PaneHalf): void {
  const seen = readPaneSeen()[`${half}:${scope}`];
  if (seen && Number.isFinite(seen.v)) notePaneLocalBase(scope, half, seen.v);
}

/** What `decideSync` needs to know about this device's copy of one half. */
function paneLocalState(
  scope: string, half: PaneHalf, local: readonly unknown[], serverVersion: number,
): { localDirty?: boolean; lastSeenVersion?: number } {
  const seen = readPaneSeen()[`${half}:${scope}`];
  if (!seen || !Number.isFinite(seen.v)) return {};
  const base = readLocalBases()[`${half}:${scope}`];
  const unsent = fingerprint(local) !== seen.h
    && base === seen.v && seen.v === serverVersion;
  return { localDirty: unsent, lastSeenVersion: seen.v };
}

// ── the decision, as a pure function ───────────────────────────────────────

export type SyncDecision =
  /**
   * The server's list replaces this device's: it has content, or (MCPFIX-01)
   * it was written EMPTY — another device or an AI client removed everything.
   */
  | { action: "adopt"; reason: "server-has-state" | "server-emptied" }
  /** Nothing on the server and nothing worth sending. */
  | { action: "nothing"; reason: "both-empty" | "already-imported" }
  /** Local state has never been imported and the server is empty; send it. */
  | { action: "import"; reason: "first-sync" }
  /** This device has an edit the server has not seen; send it. */
  | { action: "push"; reason: "local-edit" };

/**
 * What to do on load, given both sides.
 *
 * Pure so it can be reasoned about and tested without a network or a browser —
 * this is the function that decides whether a user's work survives, and it
 * should not be discoverable only by running the app.
 *
 * ── Why `localDirty` is not optional ───────────────────────────────────────
 *
 * Without it this function preferred a non-empty server UNCONDITIONALLY, and
 * `syncDrawings` writes the adopted list straight back through
 * `saveDrawings`. So an edit that had not yet reached the server — a symbol
 * switch inside the debounce window, a closed tab, a sleeping laptop, a
 * network stall — was destroyed on the next sync, including its local copy.
 * "Local data must not be discarded if a save fails" was honoured for a THROWN
 * failure and not for a save that simply never happened.
 *
 * The rule is now about MOVEMENT rather than about content: adopt only when
 * the server has genuinely moved past the version this device last saw. If it
 * has not, this device's unsent work is the newest thing in existence and is
 * pushed. If it has, another device really did write, and the conflict rule
 * applies — its version wins, which is the same rule a stale write hits.
 */
export function decideSync(input: {
  serverVersion: number;
  serverCount: number;
  localCount: number;
  alreadyImported: boolean;
  /**
   * Whether the server has ever held THIS list — even empty.
   *
   * Distinct from `serverVersion > 0`, which was doing this job and could not.
   * A pane's Pine studies and its built-in studies share one row and one
   * version, so once either half created the row the version was non-zero for
   * both — and each half then read the other's existence as proof that its own
   * empty list was a deliberate deletion. One half stopped uploading the
   * user's scripts forever; the other adopted an empty list over the top of
   * the user's studies and pushed that deletion to every device.
   *
   * For drawings there is only one list, so this IS `serverVersion > 0`. For a
   * pane half it is that half's own written flag, which migration 031 added
   * precisely because a concurrency token could not answer it.
   */
  serverEverWritten?: boolean;
  /** This device has edits it has not managed to send. */
  localDirty?: boolean;
  /** The server version this device last read or wrote; 0 if it has not. */
  lastSeenVersion?: number;
}): SyncDecision {
  const dirty = input.localDirty === true;
  const lastSeen = input.lastSeenVersion ?? 0;

  // Unsent work, and the server has not moved since this device last looked:
  // there is nothing to adopt that this device does not already have, and its
  // own edit is the newest thing anywhere.
  if (dirty && input.serverVersion <= lastSeen) {
    return { action: "push", reason: "local-edit" };
  }

  // The server having anything at all wins — it has moved past what this
  // device last saw, so it is another device's newer work.
  if (input.serverVersion > 0 && input.serverCount > 0) {
    return { action: "adopt", reason: "server-has-state" };
  }
  if (input.localCount === 0) return { action: "nothing", reason: "both-empty" };
  /*
   * A list the server has held before and that is now empty is a deliberate
   * "the user deleted everything", so re-importing would resurrect it.
   *
   * `serverEverWritten` rather than `serverVersion > 0`: see above. It falls
   * back to the version only for a caller with a single list, where the two
   * are the same statement.
   */
  const everWritten = input.serverEverWritten ?? input.serverVersion > 0;
  /*
   * MCPFIX-01: and this device adopts that deletion. Answering "nothing" left
   * the caller holding its local list on the server's NEW version, so its next
   * save — any edit, or simply the restored list being saved back on load —
   * carried that list over the deletion without a conflict: an MCP
   * `change_undo`, or a removal on another device, silently reverted by the
   * next reload. A device with unsent work on a server that has not moved was
   * answered above (`push`).
   */
  if (everWritten) return { action: "adopt", reason: "server-emptied" };
  if (input.alreadyImported) {
    return { action: "nothing", reason: "already-imported" };
  }
  return { action: "import", reason: "first-sync" };
}

// ── drawings ───────────────────────────────────────────────────────────────

export interface DrawingSync {
  drawings: Drawing[];
  version: number;
  /** What happened, so the caller can say so rather than guess. */
  decision: SyncDecision;
  /** True when the server could not be reached; local state is authoritative. */
  offline: boolean;
}

/**
 * Reconcile one instrument's drawings with the server.
 *
 * Total: every failure path returns the LOCAL list, because a sync that cannot
 * reach the server must leave the user exactly as they were.
 */
export async function syncDrawings(
  symbol: string,
  state: { localDirty?: boolean; lastSeenVersion?: number } = {}
): Promise<DrawingSync> {
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  const local = loadDrawings(symbol);
  if (!owner) return { drawings: local, version: 0, offline: true, decision: STALE };
  let server: { drawings: unknown[]; version: number };
  try {
    server = await api.getChartDrawings(symbol);
  } catch {
    return {
      drawings: local, version: 0, offline: true,
      decision: { action: "nothing", reason: "both-empty" },
    };
  }
  if (!ownsAccountStorage(owner)) return { drawings: local, version: 0, offline: true, decision: STALE };

  const decision = decideSync({
    serverVersion: server.version,
    serverCount: server.drawings.length,
    localCount: local.length,
    alreadyImported: hasImported("drawings", symbol),
    localDirty: state.localDirty,
    lastSeenVersion: state.lastSeenVersion,
  });

  if (decision.action === "push") {
    // An edit this device made and never managed to send. It is the newest
    // thing in existence, so it goes up rather than being replaced.
    const pushed = await pushDrawings(symbol, local, server.version);
    return {
      drawings: renderableDrawings(pushed.drawings), version: pushed.version,
      decision, offline: pushed.offline,
    };
  }

  if (decision.action === "adopt") {
    const adopted = server.drawings as Drawing[];
    // Written through the local store too, so an offline reload still has it.
    saveDrawings(symbol, adopted);
    noteImported("drawings", symbol);
    return { drawings: renderableDrawings(adopted), version: server.version, decision, offline: false };
  }

  if (decision.action === "import") {
    try {
      const saved = await api.putChartDrawings(symbol, local, server.version);
      if (!ownsAccountStorage(owner)) return { drawings: local, version: 0, offline: true, decision: STALE };
      noteImported("drawings", symbol);
      // A 409 comes back as the CURRENT state, which is the right answer:
      // another device got there first, so adopt rather than retry.
      const drawings = saved.drawings as Drawing[];
      saveDrawings(symbol, drawings);
      return { drawings: renderableDrawings(drawings), version: saved.version, decision, offline: false };
    } catch {
      // The import failed. Local state is untouched and will be tried again.
      return { drawings: local, version: server.version, decision, offline: true };
    }
  }

  return { drawings: local, version: server.version, decision, offline: false };
}

/**
 * Save an edit, adopting the server's state if this client was stale.
 *
 * Returns what is now true — which after a conflict is the SERVER's list, not
 * the one that was passed in. A caller that ignored that would keep trying to
 * write a version that no longer exists.
 */
export async function pushDrawings(
  symbol: string, drawings: Drawing[], baseVersion: number
): Promise<{ drawings: Drawing[]; version: number; conflicted: boolean; offline: boolean }> {
  saveDrawings(symbol, drawings);
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  if (!ownsAccountStorage(owner)) return { drawings, version: baseVersion, conflicted: false, offline: true };
  try {
    const saved = await api.putChartDrawings(symbol, drawings, baseVersion);
    if (!ownsAccountStorage(owner)) return { drawings, version: baseVersion, conflicted: false, offline: true };
    // The server's own answer, not arithmetic over the version. A first write
    // refused because the row already exists comes back at version 1 with
    // `baseVersion` 0, and 0 + 1 is 1 — so the refusal used to be
    // indistinguishable from success, and the edit was silently not saved.
    const { conflicted } = saved;
    const next = saved.drawings as Drawing[];
    if (conflicted) saveDrawings(symbol, next);
    return { drawings: renderableDrawings(next), version: saved.version, conflicted, offline: false };
  } catch {
    // Offline. The edit is in localStorage and will go up on the next sync.
    return { drawings, version: baseVersion, conflicted: false, offline: true };
  }
}

// ── pane studies ───────────────────────────────────────────────────────────

/*
 * ── B-20: one row, one version, one queue ──────────────────────────────────
 *
 * A pane's two halves are one server row with one version, and they are
 * written by two hooks. Each hook used to keep its own copy of that version:
 * on every load both restored, both saved 1.2s later against the version they
 * had both read, and the second was refused — `PUT …/panes/p1` → 409 on every
 * page load. Outside a load the same race dropped a real edit: change one
 * half within a second of the other and the second change never landed.
 *
 * So the row's version is held HERE, per scope, and every write to a row
 * waits for the one before it and goes out on the newest version this browser
 * has heard. What each half last looked like on the server is kept too, so a
 * refusal can be told apart: if the refused half is exactly what this browser
 * last saw, nobody else touched it — the version moved for another reason —
 * and the write is re-based and sent once more. If it changed, another device
 * edited it, and the existing rule (adopt) applies.
 */
interface PaneRowState {
  version: number;
  native: string | null;
  pine: string | null;
  /*
   * MCPFIX-01: the earliest version this browser heard each half holding what
   * it holds now (Infinity: never heard). A write based on version `b` may be
   * re-based onto `version` only when its half has not changed since `b` —
   * `<half>Since <= b`. Comparing with the half "as last heard" was not enough:
   * the OTHER half's response is heard too, so a Pine change another client
   * made (an MCP `change_undo`) became "what this browser last saw" the moment
   * a built-in edit landed, and the Pine hook's stale list was then re-based
   * over it.
   */
  nativeSince: number;
  pineSince: number;
  tail: Promise<unknown>;
}
const paneRows = new Map<string, PaneRowState>();

function paneRow(scope: string): PaneRowState {
  let row = paneRows.get(scope);
  if (!row) {
    row = {
      version: 0, native: null, pine: null,
      nativeSince: Number.POSITIVE_INFINITY, pineSince: Number.POSITIVE_INFINITY,
      tail: Promise.resolve(),
    };
    paneRows.set(scope, row);
  }
  return row;
}

/** Record what the server just said about a row. */
function heardPaneRow(
  scope: string, said: { version: number; native?: unknown[]; pine?: unknown[] },
  /**
   * The half this browser itself just wrote, when `said` is that write's
   * acknowledgement. Its change is this tab's own (review F1): a later write
   * of the same half from the same hook carries the newer list and supersedes
   * it, so it must stay re-basable — only a change made ELSEWHERE moves `since`.
   */
  own?: PaneHalf,
): void {
  const row = paneRow(scope);
  if (said.version < row.version) return;
  row.version = said.version;
  if (said.native !== undefined) {
    const native = JSON.stringify(said.native);
    if (native !== row.native && !(own === "native" && row.nativeSince !== Number.POSITIVE_INFINITY)) {
      row.nativeSince = said.version;
    }
    row.native = native;
  }
  if (said.pine !== undefined) {
    const pine = JSON.stringify(said.pine);
    if (pine !== row.pine && !(own === "pine" && row.pineSince !== Number.POSITIVE_INFINITY)) {
      row.pineSince = said.version;
    }
    row.pine = pine;
  }
}

/**
 * The version a write of one half, based on `base`, may go out on.
 *
 * The newest version this browser heard (B-20) only when that half has not
 * changed since `base`; otherwise `base` itself, so the server refuses the
 * write and the conflict rule (adopt) applies.
 */
function rebasedFor(row: PaneRowState, half: "native" | "pine", base: number): number {
  const since = half === "native" ? row.nativeSince : row.pineSince;
  return since <= base ? Math.max(base, row.version) : base;
}

/** Run one write to a row after the one before it has settled. */
function queuePaneWrite<T>(scope: string, write: (row: PaneRowState) => Promise<T>): Promise<T> {
  const row = paneRow(scope);
  const next = row.tail.then(() => write(row), () => write(row));
  row.tail = next.catch(() => undefined);
  return next;
}

/** Forget every row. Exported for tests; a browser never needs it. */
export function resetPaneRows(): void {
  paneRows.clear();
}

export interface PaneSync {
  native: StoredNativeStudy[];
  pine: unknown[];
  version: number;
  decision: SyncDecision;
  offline: boolean;
}

/**
 * Reconcile one pane's studies.
 *
 * `localPine` is what the Pine hook holds. It is a parameter rather than
 * something read from storage here because the two engines' stores are owned
 * by two different hooks, and this module reading one of them behind its
 * owner's back is how the two come to disagree about what is applied.
 */
export async function syncPaneStudies(
  scope: string = PRIMARY_SCOPE, localPine: unknown[] = []
): Promise<PaneSync> {
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  const localNative = loadStoredNative(scope);
  if (!owner) return { native: localNative, pine: localPine, version: 0, offline: true, decision: STALE };
  let server: {
    pine: unknown[]; native: unknown[]; version: number;
    pineWritten: boolean; nativeWritten: boolean;
  };
  try {
    server = await api.getChartPaneStudies(scope);
  } catch {
    return {
      native: localNative, pine: localPine, version: 0, offline: true,
      decision: { action: "nothing", reason: "both-empty" },
    };
  }
  if (!ownsAccountStorage(owner)) {
    return { native: localNative, pine: localPine, version: 0, offline: true, decision: STALE };
  }
  heardPaneRow(scope, server);

  /*
   * Decided on the BUILT-IN half alone.
   *
   * It used to count `server.native.length + server.pine.length`, so the Pine
   * half's studies were evidence that the built-in half had server state —
   * and the adopt branch then wrote the server's empty native list over the
   * user's own studies, locally and then everywhere.
   */
  const decision = decideSync({
    serverVersion: server.version,
    serverCount: server.native.length,
    serverEverWritten: server.nativeWritten,
    localCount: localNative.length,
    alreadyImported: hasImported("panes", scope),
    ...paneLocalState(scope, "native", localNative, server.version),
  });

  if (decision.action === "push") {
    // An edit this device made and never sent, on a server that has not moved
    // since it last agreed with it (review F2): it goes up, as for drawings.
    const pushed = await pushPaneStudies(scope, localNative, server.version);
    return {
      native: pushed.native, pine: server.pine, version: pushed.version, offline: pushed.offline,
      decision: pushed.adopted ? { action: "adopt", reason: "server-has-state" } : decision,
    };
  }

  if (decision.action === "adopt") {
    const native = server.native as StoredNativeStudy[];
    // `loadStoredNative` returns only the rows this build can run, and
    // `saveStoredNative` writes the unknown ones back beside them — so a
    // layout written by a NEWER build degrades to a working chart rather than
    // an empty one, and this build is never the thing that deletes a study it
    // simply did not recognise.
    saveStoredNative(native, scope);
    notePaneLocalBase(scope, "native", server.version);
    noteImported("panes", scope);
    notePaneSeen(scope, "native", server.version, native);
    return { native, pine: server.pine, version: server.version, decision, offline: false };
  }

  if (decision.action === "import") {
    try {
      // The built-in half only. `localPine` is this caller's view of somebody
      // else's list, and writing it here is how the Pine half's own import
      // came to be pre-empted by an empty one.
      const saved = await queuePaneWrite(scope, (row) => ownsAccountStorage(owner)
        ? api.putChartPaneStudies(scope, {
          native: localNative, baseVersion: Math.max(server.version, row.version),
        })
        : Promise.reject(new Error("account changed")));
      if (!ownsAccountStorage(owner)) {
        return { native: localNative, pine: localPine, version: 0, offline: true, decision: STALE };
      }
      heardPaneRow(scope, saved, saved.conflicted ? undefined : "native");
      noteImported("panes", scope);
      const native = saved.native as StoredNativeStudy[];
      saveStoredNative(native, scope);
      notePaneLocalBase(scope, "native", saved.version);
      notePaneSeen(scope, "native", saved.version, native);
      return { native, pine: saved.pine, version: saved.version, decision, offline: false };
    } catch {
      return { native: localNative, pine: localPine, version: server.version, decision, offline: true };
    }
  }

  return {
    native: localNative, pine: localPine, version: server.version, decision, offline: false,
  };
}

/**
 * How many times a write is repeated when the server refuses it for a half it
 * has never held.
 *
 * A refusal like that is not a conflict about this half's content (see
 * `pushPaneStudies`), so the write is simply re-based and sent again. It is
 * bounded because each attempt is one more round trip on a row that somebody
 * else is actively writing, and unbounded retrying against a busy row is a
 * spin rather than a save. Three is far past the case this exists for — a
 * pane's two halves saved a moment apart — and short enough to give up
 * politely, which is safe now that giving up no longer discards anything.
 */
const UNWRITTEN_HALF_ATTEMPTS = 3;

/**
 * Save this pane's BUILT-IN studies, leaving its Pine studies alone.
 *
 * The `pine` half is deliberately not sent. It belongs to another hook, and a
 * writer that sends `[]` for a list it does not own deletes it — which is what
 * this function used to do, and what would have destroyed every Pine study on
 * the pane the moment Pine sync existed.
 */
export async function pushPaneStudies(
  scope: string, native: StoredNativeStudy[], baseVersion: number
): Promise<{
  native: StoredNativeStudy[]; version: number; conflicted: boolean;
  /** The returned list is the SERVER's and replaces this device's. */
  adopted: boolean;
  offline: boolean;
}> {
  saveStoredNative(native, scope);
  notePaneLocalBase(scope, "native", baseVersion);
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  if (!ownsAccountStorage(owner)) return { native, version: baseVersion, conflicted: false, adopted: false, offline: true };
  try {
    /*
     * Including the rows this build cannot run.
     *
     * Sending only what this build understands would make an older client the
     * thing that deletes a newer one's study from the shared row — the same
     * loss `saveStoredNative` now prevents on disk, one layer out.
     */
    const payload = [...native, ...unknownStoredNative(scope)];
    return await queuePaneWrite(scope, async (row) => {
      if (!ownsAccountStorage(owner)) throw new Error("account changed");
      let saved = await api.putChartPaneStudies(scope, {
        native: payload, baseVersion: rebasedFor(row, "native", baseVersion),
      });
      // B-20: refused, but this half has not changed since the version this
      // write was based on — the version moved for some other reason. Re-based
      // once, then the rules below apply as they always have.
      if (saved.conflicted && saved.nativeWritten) {
        heardPaneRow(scope, saved);
        if (rebasedFor(row, "native", baseVersion) === saved.version) {
          saved = await api.putChartPaneStudies(scope, { native: payload, baseVersion: saved.version });
        }
      }
      /*
       * ── A conflict that is not this half's conflict ────────────────────────
       *
       * The status is the only thing that knows whether the write landed (see
       * `pushDrawings`), and for a PANE there are two writers on one row. The
       * first study of each kind is saved a moment apart, so the second one
       * arrives with `baseVersion: 0` — "I believe nothing is stored" — and
       * meets a row the OTHER half has just created. The server is right to
       * refuse it, and adopting the refusal would throw away the study the user
       * has just applied: the server's copy of this half is empty because this
       * half has never been written, not because anybody deleted anything.
       *
       * `nativeWritten` is what distinguishes those two, and it is already in
       * the 409 body. So: refused, and the server has never held this half —
       * write again against the version it just reported. Once, and only in that
       * case; a genuine conflict with another device's edit still adopts.
       */
      for (let attempt = 0;
        attempt < UNWRITTEN_HALF_ATTEMPTS && saved.conflicted && !saved.nativeWritten;
        attempt += 1
      ) {
        saved = await api.putChartPaneStudies(scope, { native: payload, baseVersion: saved.version });
      }
      if (!ownsAccountStorage(owner)) throw new Error("account changed");
      const { conflicted } = saved;
      /*
       * Adopt only a half the server has actually held.
       *
       * The retries above answer the ordinary case, and a single retry answered
       * it — but if another writer lands during the retry too, the last refusal
       * STILL carries an empty list for a half nobody has ever written, and
       * saving that is the same silent deletion one race deeper. So the rule is
       * about the flag rather than about how many attempts were spent: an empty
       * list from a half the server has never written is the absence of a write,
       * never a deletion. This device keeps what the user applied, reports that
       * it adopted nothing, and writes again on the next edit — against the
       * version the server has just told it about, which is the one that lands.
       */
      const adopted = conflicted && saved.nativeWritten;
      const next = conflicted && !adopted ? native : (saved.native as StoredNativeStudy[]);
      if (adopted) {
        saveStoredNative(next, scope);
        notePaneLocalBase(scope, "native", saved.version);
      }
      heardPaneRow(scope, saved, conflicted ? undefined : "native");
      if (!conflicted) notePaneSeen(scope, "native", saved.version, native);
      else if (adopted) notePaneSeen(scope, "native", saved.version, next);
      return { native: next, version: saved.version, conflicted, adopted, offline: false };
    });
  } catch {
    return { native, version: baseVersion, conflicted: false, adopted: false, offline: true };
  }
}

/**
 * Reconcile this pane's PINE studies with the server.
 *
 * A separate entry point from `syncPaneStudies` because the two halves are
 * restored by two different hooks at two different moments, and each must be
 * able to reconcile without waiting for — or speaking for — the other.
 *
 * A row whose Pine list is empty while its native list is not is NOT "nothing
 * stored": the pane exists, the native half wrote it, and this half genuinely
 * has nothing. So the decision is made on the Pine list alone.
 */
export async function syncPanePine(
  scope: string, localPine: readonly StoredPineStudy[]
): Promise<{
  pine: StoredPineStudy[]; version: number; decision: SyncDecision; offline: boolean;
}> {
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  if (!owner) return { pine: [...localPine], version: 0, offline: true, decision: STALE };
  let server: { pine: unknown[]; native?: unknown[]; version: number; pineWritten: boolean };
  try {
    server = await api.getChartPaneStudies(scope);
  } catch {
    return {
      pine: [...localPine], version: 0, offline: true,
      decision: { action: "nothing", reason: "both-empty" },
    };
  }
  if (!ownsAccountStorage(owner)) return { pine: [...localPine], version: 0, offline: true, decision: STALE };
  heardPaneRow(scope, server);

  const decision = decideSync({
    serverVersion: server.version,
    serverCount: server.pine.length,
    serverEverWritten: server.pineWritten,
    localCount: localPine.length,
    alreadyImported: hasImported("pine", scope),
    ...paneLocalState(scope, "pine", localPine, server.version),
  });

  if (decision.action === "push") {
    // Review F2: this device's unsent edit on an unmoved server goes up.
    const pushed = await pushPanePine(scope, [...localPine], server.version);
    return {
      pine: pushed.pine as StoredPineStudy[], version: pushed.version, offline: pushed.offline,
      decision: pushed.adopted ? { action: "adopt", reason: "server-has-state" } : decision,
    };
  }

  if (decision.action === "adopt") {
    noteImported("pine", scope);
    notePaneSeen(scope, "pine", server.version, server.pine);
    return {
      pine: server.pine as StoredPineStudy[], version: server.version,
      decision, offline: false,
    };
  }

  if (decision.action === "import") {
    const pushed = await pushPanePine(scope, [...localPine], server.version);
    if (!ownsAccountStorage(owner)) return { pine: [...localPine], version: 0, offline: true, decision: STALE };
    noteImported("pine", scope);
    return {
      pine: pushed.pine as StoredPineStudy[], version: pushed.version,
      decision, offline: pushed.offline,
    };
  }

  return { pine: [...localPine], version: server.version, decision, offline: false };
}

/**
 * Save this pane's PINE studies, leaving its built-in studies alone.
 *
 * The mirror of `pushPaneStudies`, and separate for the same reason: each hook
 * writes only the half it owns.
 */
export async function pushPanePine(
  scope: string, pine: unknown[], baseVersion: number
): Promise<{
  pine: unknown[]; version: number; conflicted: boolean;
  /** The returned list is the SERVER's and replaces this device's. */
  adopted: boolean;
  offline: boolean;
}> {
  const owner = settledAccountOwner() ?? await accountStorageOwner();
  if (!ownsAccountStorage(owner)) return { pine, version: baseVersion, conflicted: false, adopted: false, offline: true };
  try {
    return await queuePaneWrite(scope, async (row) => {
      if (!ownsAccountStorage(owner)) throw new Error("account changed");
      let saved = await api.putChartPaneStudies(scope, {
        pine, baseVersion: rebasedFor(row, "pine", baseVersion),
      });
      // B-20: the same once-only re-base as `pushPaneStudies`, for this half.
      if (saved.conflicted && saved.pineWritten) {
        heardPaneRow(scope, saved);
        if (rebasedFor(row, "pine", baseVersion) === saved.version) {
          saved = await api.putChartPaneStudies(scope, { pine, baseVersion: saved.version });
        }
      }
      // The mirror of `pushPaneStudies`: a write refused because the BUILT-IN
      // half created the row is not a conflict about Pine studies, so it is
      // re-based and sent again — and an empty list for a half the server has
      // never written is never adopted over what this device holds.
      for (let attempt = 0;
        attempt < UNWRITTEN_HALF_ATTEMPTS && saved.conflicted && !saved.pineWritten;
        attempt += 1
      ) {
        saved = await api.putChartPaneStudies(scope, { pine, baseVersion: saved.version });
      }
      if (!ownsAccountStorage(owner)) throw new Error("account changed");
      const { conflicted } = saved;
      const adopted = conflicted && saved.pineWritten;
      heardPaneRow(scope, saved, conflicted ? undefined : "pine");
      if (!conflicted) notePaneSeen(scope, "pine", saved.version, pine);
      else if (adopted) notePaneSeen(scope, "pine", saved.version, saved.pine);
      return {
        pine: conflicted && !adopted ? pine : saved.pine,
        version: saved.version, conflicted, adopted, offline: false,
      };
    });
  } catch {
    return { pine, version: baseVersion, conflicted: false, adopted: false, offline: true };
  }
}
