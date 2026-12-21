"use client";
/**
 * Saved chart layouts — the server-side ones, not the pane arrangement.
 *
 * Two different things are called a "layout" in this product and they are kept
 * apart on purpose:
 *
 *   a SAVED LAYOUT is a named workspace snapshot in PostgreSQL — symbol,
 *   timeframe, history depth, strategy, its params and properties, and the
 *   moving averages. It describes ONE chart, so opening one applies it to the
 *   focused pane;
 *   the PANE ARRANGEMENT — how many charts and where — is device-local
 *   furniture in `lib/workspace`, because it is about this screen.
 *
 * R23 S4: since TVP8 a saved layout also SNAPSHOTS that arrangement (panes,
 * studies, sync — see `lib/layoutWorkspace`), and since R23 an edit to it is
 * an unsaved change like a symbol change: the page recomputes the state when
 * the workspace, a study or a sync choice changes, and `dirty` compares the
 * arrangement's canonical fingerprint, not only the focused pane's fields.
 *
 * Saving is the one place a silent failure is unacceptable: a layout is an
 * arrangement a user made deliberately, and "Layout saved" when the request
 * failed means they close the tab believing it is safe (FE-13). Autosave is
 * the exception to interrupting — the user did not ask for that write and is
 * mid-work — so its failure is reported quietly in the layout menu instead.
 */
import { analysisViewCovers } from "@/lib/analysis/chartChrome";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import * as layoutStore from "./layouts";
import type { Layout, WorkspaceState } from "./layouts";
import { describeAction, said, type FailureCopy } from "./errorCopy";
import { ApiError, isLayoutNameTaken, isStaleRevision } from "./api";
import { forget, recall, remember } from "./browserStorage";
import { layoutFingerprint } from "./layoutWorkspace";

/** What the person is told when a save met a newer copy saved elsewhere (review F1). */
export const LAYOUT_CHANGED_ELSEWHERE: FailureCopy = {
  headline: "This layout changed elsewhere; reloaded.",
  detail: "Another tab or a connected application saved this layout after this page read it. "
    + "The saved version is now on the chart; make your change again if you still want it.",
};

/** Said after "Keep mine": the person's workspace was written over the other copy. */
export const LAYOUT_KEPT_MINE = "Kept your version of this layout and saved it over the other change.";

/**
 * JSON.stringify with recursively sorted keys — server JSONB reorders keys.
 *
 * Through a JSON round trip first, so an `undefined` field (absent on the
 * server's copy) and `-0` cannot make two identical layouts look different and
 * set autosave writing the same thing forever.
 */
function stableStringify(v: unknown): string {
  return sorted(v === undefined ? null : JSON.parse(JSON.stringify(v)));
}

function sorted(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(sorted).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).sort()
      .map((k) => `${JSON.stringify(k)}:${sorted((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * What a layout puts on the chart, canonically: everything but its name and
 * bookkeeping, with the arrangement reduced to `layoutFingerprint` (no focus,
 * no visible range, no empty study lists).
 */
export function layoutContent(state: WorkspaceState): string {
  const { id: _i, name: _n, updatedAt: _u, revision: _r, workspace, ...rest } = state as Layout;
  return stableStringify({ ...rest, workspace: layoutFingerprint(workspace) });
}

function workspaceOf(l: Layout): string {
  return layoutContent(l);
}

/**
 * Has the workspace drifted from this saved layout?
 *
 * A record saved before R23 carries no Pine list and no sync choices. That is
 * "not recorded", not "none": compared literally, merely opening such a layout
 * read as an unsaved change and autosave wrote whatever this browser happened
 * to hold into it. So what the record does not carry is not compared.
 */
export function layoutDrifted(saved: Layout, current: WorkspaceState): boolean {
  const savedWs = saved.workspace as { pine?: unknown; sync?: unknown } | undefined;
  const strip = (state: WorkspaceState): WorkspaceState => {
    if (!state.workspace) return state;
    const { pine, sync, ...rest } = state.workspace as Record<string, unknown>;
    return { ...state, workspace: {
      ...rest,
      ...(savedWs?.pine !== undefined ? { pine } : {}),
      ...(savedWs?.sync !== undefined ? { sync } : {}),
    } };
  };
  return layoutContent(strip(saved)) !== layoutContent(strip(current));
}

/** How long autosave waits after the last change before writing (debounce). */
export const AUTOSAVE_DELAY_MS = 800;
/** After a failed autosave, how long before it tries again on its own. */
export const AUTOSAVE_RETRY_MS = 10_000;

/** R25: pauses before re-listing layouts when the first list at mount failed. */
export const LIST_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 40_000] as const;

/** One sentence for the save control: where this workspace's arrangement lives right now. */
export type LayoutSaveState = "none" | "saved" | "unsaved" | "saving" | "failed" | "reconnecting";

/*
 * ── R23 S4: which revision this browser's arrangement was based on ─────────
 *
 * At mount the layout left open is reopened from the browser's own stores,
 * which hold what was on screen including unsaved work. If ANOTHER device has
 * saved that layout since, those stores are stale: keeping them and letting
 * autosave write them would silently overwrite the other device's edit. So
 * this browser records the revision its arrangement is based on and whether
 * it had unsaved changes; a different revision at mount is "changed
 * elsewhere" and is answered — never written over without asking.
 */
const BASE_KEY = "srtrend.currentLayoutBase.v1";
interface LayoutBase { id: string; revision: string; dirty: boolean }

function readBase(): LayoutBase | null {
  try {
    const raw = recall(BASE_KEY);
    const parsed = raw ? JSON.parse(raw) as Partial<LayoutBase> : null;
    return parsed && typeof parsed.id === "string" && typeof parsed.revision === "string"
      ? { id: parsed.id, revision: parsed.revision, dirty: parsed.dirty === true } : null;
  } catch { return null; }
}

/**
 * Record that this browser's arrangement IS layout `l` at its revision — said
 * before a layout is put on the chart, because putting one up may reload the
 * page before the effect that normally records it gets to run.
 */
function recordBase(l: Layout): void {
  if (l.revision) remember(BASE_KEY, JSON.stringify({ id: l.id, revision: l.revision, dirty: false }));
}

/** What a 409 on a create or a rename says, in the product's words. */
function nameTaken(e: unknown, name: string): FailureCopy {
  return said(e instanceof ApiError && e.detail
    ? e.detail : `You already have a layout named “${name.trim()}”. Choose another name.`);
}

export interface SavedLayoutsInput {
  /** The focused pane's state, in the shape a saved layout stores. */
  workspaceState: WorkspaceState;
  /**
   * Apply a restored layout to the workspace. Must be stable.
   *
   * `how` separates the two callers, because they need different things from
   * the ARRANGEMENT. `"open"` is a user opening a layout from the menu: the
   * pane grid, the studies and the drawings it carries replace what is on
   * screen. `"restore"` is this hook reopening, at mount, the layout the user
   * left open — and the browser's own stores already hold the arrangement
   * they left, including anything they changed and did not save. Re-applying
   * the layout's copy over it there would discard that work, and it is what
   * reload-looped the page: the restore wrote the saved record, the page wrote
   * the live one straight back, and the two never agreed.
   */
  applyLayout: (state: WorkspaceState, how: "open" | "restore") => void;
  /** Called after a layout is opened — the automatic backtest. Must be stable. */
  onRestored: () => void;
  /**
   * A deep link owns the workspace this load, so the stored layout must not
   * fight it. The layout list is still fetched for the menu: the user may
   * dismiss the link, and the layout they left is then what they get on the
   * NEXT load rather than being silently replaced on this one.
   */
  skipRestore: boolean;
  /** The default name a "save" prompt offers. */
  defaultName: string;
  /**
   * R23 S4: the page has restored its workspace. Until then the state is the
   * built-in default, and comparing or autosaving it would write a blank
   * workspace over the layout. Optional for callers that are always ready.
   */
  ready?: boolean;
  /**
   * R23 S4: what "Create new layout…" starts from — one chart on the focused
   * pane's instrument and interval, no studies, default sync. Without it,
   * New behaves like Make a copy… (the arrangement on screen).
   */
  freshState?: () => WorkspaceState;
  onToast: (message: string) => void;
  /**
   * REV-UX-01: a `FailureCopy`, so a layout failure cannot be reported by
   * splicing a backend exception into the middle of a sentence. Six call sites
   * below did exactly that, two of them passing the exception ALONE.
   */
  onError: (failure: FailureCopy) => void;
}

export interface SavedLayoutsApi {
  layouts: Layout[];
  /**
   * Layout ids most-recently-opened first (TVP8 F-07).
   *
   * The menu draws the first four under `RECENTLY USED` and the `Open layout…`
   * dialog sorts the whole library by it.
   */
  recents: string[];
  currentId: string | null;
  setCurrentId: (id: string | null) => void;
  autosave: boolean;
  /** The workspace has drifted from the saved layout. */
  dirty: boolean;
  /** Last save failure (automatic or manual), or null. */
  autosaveError: string | null;
  /** R23 S4: a save is waiting out the debounce or on the wire. */
  saving: boolean;
  /** R23 S4: the one state the save control shows. */
  saveState: LayoutSaveState;
  saveNow: () => Promise<void>;
  refresh: () => Promise<void>;
  handlers: {
    onSelect: (id: string) => void;
    onSaveNow: () => void;
    onToggleAutosave: () => void;
    onCreate: () => void;
    onCopy: () => void;
    onRename: () => void;
    onDelete: (id: string) => void;
  };
}

export function useSavedLayouts(input: SavedLayoutsInput): SavedLayoutsApi {
  const ask = useAsk();
  const { workspaceState, applyLayout, onRestored, skipRestore, defaultName,
    onToast, onError, freshState } = input;
  const ready = input.ready ?? true;
  const [layouts, setLayouts] = useState<Layout[]>([]);
  const [currentLayoutId, setCurrentLayoutId] = useState<string | null>(null);
  /** R25: the list of saved layouts failed at load and is being retried. */
  const [reconnecting, setReconnecting] = useState(false);
  const [autosave, setAutosaveState] = useState(true);
  const [autosaveError, setAutosaveError] = useState<string | null>(null);
  /** TVP8 F-07: the order `RECENTLY USED` and `Open layout…` are drawn in. */
  const [recents, setRecents] = useState<string[]>([]);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** R25: the pending autosave's body, so leaving the page can send it now. */
  const autosaveRun = useRef<(() => void) | null>(null);
  /** Saves on the wire, and whether one is waiting out the debounce. */
  const [inFlight, setInFlight] = useState(0);
  const [pending, setPending] = useState(false);
  /** Bumped by a timer after a failed autosave, so it tries again on its own. */
  const [retryTick, setRetryTick] = useState(0);

  const currentLayout = useMemo(
    () => layouts.find((l) => l.id === currentLayoutId) ?? null,
    [layouts, currentLayoutId]
  );

  const dirty = useMemo(() => {
    if (!currentLayout || !ready) return false;
    return layoutDrifted(currentLayout, workspaceState);
  }, [currentLayout, workspaceState, ready]);

  const refreshLayouts = useCallback(async () => {
    try {
      setLayouts(await layoutStore.listLayouts());
    } catch { /* backend offline — keep the current list */ }
  }, []);

  /*
   * MCP-03 recheck N1: saves from THIS tab go one at a time, each naming the
   * revision the previous one returned (as `Watchlist.tsx` does). Without
   * this, an autosave still in flight and a Ctrl+S (or two autosaves on a slow
   * network) both sent the same held revision, the second was refused as
   * "changed elsewhere", and the reload could drop the newest edit.
   *
   * `held` is the revision the page's workspace is known to match: set when a
   * layout is put on the chart and by every save that lands. `generation`
   * moves when a conflict reloads the saved copy, so a save queued before that
   * (carrying the old workspace) is dropped instead of written over it.
   */
  const held = useRef(new Map<string, string>());
  /** The workspace as it is now, for a save started from a conflict answer rather than a render. */
  const workspaceRef = useRef(workspaceState);
  workspaceRef.current = workspaceState;
  /** A conflict is being answered: autosave waits, and a second conflict does not open a second question. */
  const resolving = useRef(false);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  const generation = useRef(0);
  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;
  const holdRevision = useCallback((l: Layout) => {
    if (l.revision) held.current.set(l.id, l.revision);
  }, []);
  /** Run `write` after every earlier save, with the revision it should name; `null` when superseded by a reload. */
  const chained = useCallback(<T,>(id: string, write: (base: string | undefined) => Promise<T>): Promise<T | null> => {
    const queuedAt = generation.current;
    setInFlight((n) => n + 1);
    const run = saveChain.current.then(() => {
      if (generation.current !== queuedAt) return null;
      return write(held.current.get(id) ?? layoutsRef.current.find((l) => l.id === id)?.revision);
    });
    saveChain.current = run.catch(() => undefined);
    void run.then(() => undefined, () => undefined).then(() => setInFlight((n) => n - 1));
    return run;
  }, []);

  /** Keep the held revision current the moment a save lands, before the re-list. */
  const adopt = useCallback((saved: Layout | null) => {
    if (!saved) return;
    holdRevision(saved);
    setLayouts((prev) => prev.map((l) => (l.id === saved.id ? saved : l)));
  }, [holdRevision]);

  /*
   * MCP-03 review F1: the save named a revision that is no longer current —
   * another tab or a connected application saved this layout since. Re-read,
   * and never write the stale copy over the other change without asking.
   *
   * UX-03 (recheck N2): it used to put the saved copy on the chart at once,
   * which threw away every unsaved change in the workspace — with autosave off,
   * everything since the last Ctrl+S — even when the other change was only a
   * rename. Now:
   *   - the other side changed nothing the chart shows (a rename): keep the
   *     person's workspace, adopt the new revision, save it. Nothing to ask.
   *   - it did: ask. "Keep mine" saves the workspace over it; "Load saved"
   *     (and Escape) puts the saved copy on the chart, as before.
   */
  const reloadAfterConflict = useCallback(async (id: string): Promise<void> => {
    if (resolving.current) return;
    resolving.current = true;
    // Saves queued before this answer carry a revision that is now refused.
    generation.current += 1;
    const known = layoutsRef.current.find((l) => l.id === id) ?? null;
    let fresh: Layout | undefined;
    let asked = false;
    let keepMine = false;
    try {
      let all: Layout[] | null = null;
      try { all = await layoutStore.listLayouts(); } catch { /* offline: keep what is shown */ }
      if (all) setLayouts(all);
      fresh = all?.find((l) => l.id === id);
      if (!fresh) { onError(LAYOUT_CHANGED_ELSEWHERE); return; }
      const onlyRenamed = known !== null && workspaceOf(known) === workspaceOf(fresh);
      if (onlyRenamed) keepMine = true;
      else {
        asked = true;
        keepMine = await ask.confirm({
          title: "This layout changed elsewhere",
          body: "Another tab or a connected application saved this layout after this page read it. "
            + "Keep mine saves what is on your chart over that change. Load saved puts the saved version "
            + "on the chart instead, and your unsaved changes are lost.",
          confirmLabel: "Keep mine",
          cancelLabel: "Load saved",
        });
      }
      holdRevision(fresh);
      // R23 S4: "open", so the saved ARRANGEMENT comes back too, not only its
      // symbol — the arrangement is part of what changed elsewhere.
      if (!keepMine) { recordBase(fresh); applyLayout(fresh, "open"); onError(LAYOUT_CHANGED_ELSEWHERE); return; }
    } finally {
      resolving.current = false;
    }
    try {
      const saved = await chained(id, (base) => layoutStore.saveLayout(id, workspaceRef.current, base));
      if (!saved) return;
      adopt(saved);
      await refreshLayouts();
      setAutosaveError(null);
      if (asked) onToast(LAYOUT_KEPT_MINE);
    } catch (e) {
      if (isStaleRevision(e)) { await reloadAfterConflict(id); return; }
      setAutosaveError(e instanceof Error ? e.message : String(e));
      onError(describeAction(e, "save the layout"));
    }
  }, [applyLayout, onError, onToast, holdRevision, ask, chained, adopt, refreshLayouts]);

  /** The answers below run from async code, after renders; read the latest. */
  const askRef = useRef(ask);
  askRef.current = ask;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  // Mount: import any pre-database layouts, sync deployment layouts, list them,
  // and restore the one the user left open.
  useEffect(() => {
    setAutosaveState(layoutStore.getAutosave());
    setRecents(layoutStore.getLayoutRecents());
    let live = true;
    let retry: ReturnType<typeof setTimeout> | null = null;
    /*
     * R25: one failed list (the backend restarting, a slow first request)
     * used to end the restore for good — the chart said "Unnamed, Not saved"
     * for a layout that was saved, and autosave had no layout to write to
     * until the page was reloaded. The list is retried with a growing pause;
     * nothing is written meanwhile, because nothing is current.
     */
    const listWithRetry = async (attempt: number): Promise<Layout[] | null> => {
      try {
        const all = await layoutStore.listLayouts();
        if (live) setReconnecting(false);
        return all;
      } catch {
        // R25 review m7: a layout was left open here — say we are getting it
        // back, not "Unnamed, Not saved", while the list is retried.
        if (live && !skipRestore && layoutStore.getCurrentLayoutId()) setReconnecting(attempt < LIST_RETRY_DELAYS_MS.length);
        if (!live || attempt >= LIST_RETRY_DELAYS_MS.length) return null;
        await new Promise<void>((resolve) => { retry = setTimeout(resolve, LIST_RETRY_DELAYS_MS[attempt]); });
        return live ? listWithRetry(attempt + 1) : null;
      }
    };
    (async () => {
      await layoutStore.migrateLegacyLayouts();
      await layoutStore.syncDeploymentLayouts();
      const all = await listWithRetry(0);
      if (!all || !live) return;
      setLayouts(all);
      if (skipRestore) return;
      const curId = layoutStore.getCurrentLayoutId();
      const l = curId ? all.find((x) => x.id === curId) ?? null : null;
      // Decided once the page has its own workspace (`ready`), which the
      // comparison below needs; read the base now, before anything records one.
      if (l) setPendingMount({ layout: l, base: readBase() });
    })();
    return () => { live = false; if (retry) clearTimeout(retry); };
  }, [skipRestore]);

  /*
   * Reopen the layout left open, once the page has restored its workspace.
   *
   * R23 S4: nothing about it becomes CURRENT until this is decided, so
   * autosave and the base record cannot act on a stale browser while a
   * question is on screen (review HIGH: it held the newer revision first, and
   * autosave wrote the stale arrangement over the other device's edit before
   * the person answered).
   *
   *   same revision as this browser's base → keep the browser's stores (they
   *     hold this layout plus any unsaved work), as before;
   *   moved elsewhere, nothing unsaved here → put the saved version up;
   *   moved elsewhere with unsaved work here, or no base at all (first load of
   *     this build, cleared storage) and an arrangement that differs → ask.
   */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [pendingMount, setPendingMount] = useState<{ layout: Layout; base: LayoutBase | null } | null>(null);
  useEffect(() => {
    if (!ready || !pendingMount) return;
    const { layout: l, base } = pendingMount;
    // Cleared here, which re-runs this effect: the answer below must not be
    // tied to that cleanup, only to the page still being there.
    setPendingMount(null);
    const adoptCurrent = (dirtyHere: boolean) => {
      setCurrentLayoutId(l.id);
      holdRevision(l);
      if (l.revision) remember(BASE_KEY, JSON.stringify({ id: l.id, revision: l.revision, dirty: dirtyHere }));
    };
    void (async () => {
      const sameBase = base !== null && base.id === l.id;
      const moved = sameBase && l.revision !== undefined && base!.revision !== l.revision;
      const arrangementDiffers = l.workspace?.panes != null
        && JSON.stringify(layoutFingerprint(l.workspace)) !== JSON.stringify(layoutFingerprint(workspaceRef.current.workspace));
      const ask = (moved && base!.dirty) || (!sameBase && arrangementDiffers);
      if (!moved && !ask) {
        adoptCurrent(sameBase && base!.dirty);
        if (!(sameBase && base!.dirty)) applyLayout(l, "restore");
        onRestored();
        return;
      }
      const loadSaved = !ask || !(await askRef.current.confirm({
        title: moved ? `“${l.name}” changed on another device` : `“${l.name}” differs from this browser`,
        body: (moved
          ? "It was saved somewhere else after this browser last saved it, and this browser also has unsaved changes. "
          : "The charts this browser has open are not the ones saved in this layout, and it cannot tell which is newer. ")
          + "Keep mine saves what is on this chart as the layout. Load saved puts the saved layout on the chart "
          + "instead, and the charts here are replaced.",
        confirmLabel: "Keep mine",
        cancelLabel: "Load saved",
      }));
      if (!mounted.current) return;
      adoptCurrent(!loadSaved);
      if (loadSaved) {
        recordBase(l);
        if (moved) onToastRef.current(`“${l.name}” was saved on another device; its latest version is on the chart.`);
        applyLayout(l, "open");
      }
      onRestored();
    })();
  }, [ready, pendingMount, applyLayout, onRestored, holdRevision]);

  // Record which revision this browser's arrangement is based on (see BASE_KEY).
  useEffect(() => {
    if (!ready || !currentLayout) return;
    const revision = held.current.get(currentLayout.id) ?? currentLayout.revision;
    if (revision) remember(BASE_KEY, JSON.stringify({ id: currentLayout.id, revision, dirty }));
  }, [ready, currentLayout, dirty]);

  /*
   * What the last save SENT, per layout. If the server hands back something
   * that still compares different (it normalised a field), autosave must not
   * write the same state again and again; one write per actual change.
   */
  const lastSent = useRef(new Map<string, string>());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (retryTimer.current) clearTimeout(retryTimer.current); }, []);

  // Autosave (debounced) when enabled and the workspace drifts from the layout.
  useEffect(() => {
    if (!ready || !autosave || !currentLayoutId || !dirty) { setPending(false); return; }
    const id = currentLayoutId;
    const state = workspaceState;
    const content = layoutContent(state);
    if (lastSent.current.get(id) === content && !autosaveError) { setPending(false); return; }
    setPending(true);
    const run = (): void => {
      autosaveTimer.current = null;
      autosaveRun.current = null;
      setPending(false);
      if (resolving.current) return; // the person is answering a conflict; their answer saves
      lastSent.current.set(id, content);
      // Autosave is the one place a failure should not interrupt: the user did
      // not ask for this write and is mid-work. It is still SAID, in the
      // layout menu's own state, and tried again on its own (R23 S4).
      void chained(id, (base) => layoutStore.saveLayout(id, state, base))
        .then(adopt)
        .then(refreshLayouts)
        .then(() => setAutosaveError(null))
        .catch((e: Error) => {
          lastSent.current.delete(id);
          if (isStaleRevision(e)) { setAutosaveError(null); void reloadAfterConflict(id); return; }
          setAutosaveError(e.message);
          if (retryTimer.current) clearTimeout(retryTimer.current);
          retryTimer.current = setTimeout(() => setRetryTick((n) => n + 1), AUTOSAVE_RETRY_MS);
        });
    };
    const timer = setTimeout(run, AUTOSAVE_DELAY_MS);
    autosaveTimer.current = timer;
    autosaveRun.current = run;
    return () => {
      clearTimeout(timer);
      if (autosaveTimer.current === timer) { autosaveTimer.current = null; autosaveRun.current = null; }
    };
    // `autosaveError` is read, not a trigger: a failure retries on `retryTick`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, autosave, currentLayoutId, dirty, workspaceState, refreshLayouts, chained, adopt, reloadAfterConflict,
    retryTick]);

  /**
   * R23 S4: leaving a layout writes its pending autosave first.
   *
   * Opening another layout used to clear the debounce timer with the effect
   * that owned it, so the last change made before switching — inside the
   * 800 ms — was never written. With autosave off there is nothing to flush:
   * the menu asks before discarding instead.
   */
  const flushBeforeLeaving = useCallback(async (nextName: string): Promise<boolean> => {
    if (!autosave || !currentLayoutId || !dirty) return true;
    if (autosaveTimer.current) { clearTimeout(autosaveTimer.current); autosaveTimer.current = null; }
    setPending(false);
    const id = currentLayoutId;
    try {
      const saved = await chained(id, (base) => layoutStore.saveLayout(id, workspaceRef.current, base));
      // Superseded by a conflict being answered: that answer decides, not this switch.
      if (!saved) return false;
      adopt(saved);
      setAutosaveError(null);
      return true;
    } catch (e) {
      setAutosaveError(e instanceof Error ? e.message : String(e));
      return askRef.current.confirm({
        title: `“${currentLayout?.name ?? "This layout"}” could not be saved`,
        body: `${e instanceof Error ? e.message : String(e)}. Opening “${nextName}” now loses the changes `
          + "that were not saved. Cancel to stay and try Save layout again.",
        confirmLabel: `Discard and open “${nextName}”`, tone: "danger",
      });
    }
  }, [autosave, currentLayoutId, dirty, chained, adopt, currentLayout]);

  /*
   * R25 final review: an arrangement change inside the autosave debounce was
   * lost when the tab closed. Leaving the page (pagehide, or the tab going
   * hidden — the last event mobile reliably delivers) sends it at once; the
   * PATCH is keepalive (api.ts).
   */
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const flush = (): void => {
      const run = autosaveRun.current;
      if (!run || !autosaveTimer.current) return;
      clearTimeout(autosaveTimer.current);
      run();
    };
    const onVisibility = (): void => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.removeEventListener("pagehide", flush); document.removeEventListener("visibilitychange", onVisibility); };
  }, []);

  /** Put a just-created layout on the chart and make it the current, recent one. */
  const adoptCreated = useCallback(async (l: Layout, apply: boolean) => {
    setRecents(layoutStore.noteLayoutOpened(l.id));
    setCurrentLayoutId(l.id);
    holdRevision(l);
    lastSent.current.set(l.id, layoutContent(l));
    await refreshLayouts();
    if (apply) { recordBase(l); applyLayout(l, "open"); onRestored(); }
  }, [holdRevision, refreshLayouts, applyLayout, onRestored]);

  // ⌘S / Ctrl+S saves the current layout, like TV.
  const saveNow = useCallback(async () => {
    try {
      if (currentLayoutId) {
        if (autosaveTimer.current) { clearTimeout(autosaveTimer.current); autosaveTimer.current = null; }
        setPending(false);
        const saved = await chained(currentLayoutId,
          (base) => layoutStore.saveLayout(currentLayoutId, workspaceState, base));
        if (!saved) return; // superseded: the saved copy was reloaded meanwhile, and the person told
        adopt(saved);
        await refreshLayouts();
        setAutosaveError(null);
        onToast("Layout saved");
      } else {
        /*
         * TVP8 round two: the product's own dialog, not a browser sheet.
         * R23 S4: a first save CREATES — a name already in use is refused
         * rather than written over that layout.
         */
        const name = await ask.promptFor({
          title: "Save this layout", label: "Name", defaultValue: defaultName,
          confirmLabel: "Save",
        });
        if (name !== null) {
          try {
            const l = await layoutStore.createLayout(name, workspaceState, { createOnly: true });
            await adoptCreated(l, false);
            onToast("Layout saved");
          } catch (e) {
            if (isLayoutNameTaken(e)) { onError(nameTaken(e, name)); return; }
            throw e;
          }
        }
      }
    } catch (e) {
      if (currentLayoutId && isStaleRevision(e)) { await reloadAfterConflict(currentLayoutId); return; }
      // Previously this reported "Layout saved" whether or not anything was
      // saved, which is the one thing a save confirmation must never do.
      if (currentLayoutId) setAutosaveError(e instanceof Error ? e.message : String(e));
      onError(describeAction(e, "save the layout"));
    }
  }, [currentLayoutId, workspaceState, defaultName, refreshLayouts, onToast, onError, ask, chained, adopt,
    reloadAfterConflict, adoptCreated]);

  const layoutHandlers = useMemo(() => ({
    onSelect: (id: string) => {
      const l = layouts.find((x) => x.id === id);
      if (!l) return;
      void (async () => {
        if (id !== currentLayoutId && !(await flushBeforeLeaving(l.name))) return;
        layoutStore.setCurrentLayoutId(id);
        // TVP8 F-07: opening a layout is what makes it recent. The menu's
        // `RECENTLY USED` reads this order and the `Open layout…` dialog sorts
        // by it, so switching has to be the thing that writes it.
        setRecents(layoutStore.noteLayoutOpened(id));
        setCurrentLayoutId(id);
        holdRevision(l);
        recordBase(l);
        applyLayout(l, "open");
        onRestored();
      })();
    },
    onSaveNow: () => { void saveNow(); },
    onToggleAutosave: () => {
      const next = !autosave;
      layoutStore.setAutosave(next);
      setAutosaveState(next);
    },
    /*
     * R23 S4: "Create new layout…" starts a NEW arrangement — one chart on
     * the focused instrument and interval, no studies, default sync — where
     * it used to save a second copy of the one on screen, which is what
     * "Make a copy…" is for.
     */
    onCreate: () => {
      void (async () => {
        const name = await ask.promptFor({
          title: "New layout", label: "Name", defaultValue: defaultName, confirmLabel: "Create",
        });
        if (name === null) return;
        if (!(await flushBeforeLeaving(name))) return;
        try {
          const l = await layoutStore.createLayout(name, freshState ? freshState() : workspaceState,
            { createOnly: true });
          await adoptCreated(l, freshState !== undefined);
        } catch (e) {
          onError(isLayoutNameTaken(e) ? nameTaken(e, name) : describeAction(e, "create the layout"));
        }
      })();
    },
    /** An independent record: later edits to either never reach the other. */
    onCopy: () => {
      void (async () => {
        const name = await ask.promptFor({
          title: "Copy this layout", label: "Name",
          defaultValue: `${currentLayout?.name ?? "Layout"} copy`, confirmLabel: "Copy",
        });
        if (name === null) return;
        try {
          const l = await layoutStore.createLayout(name, workspaceState, { createOnly: true });
          await adoptCreated(l, false);
          onToast(`Copied to “${l.name}”`);
        } catch (e) {
          onError(isLayoutNameTaken(e) ? nameTaken(e, name) : describeAction(e, "copy the layout"));
        }
      })();
    },
    onRename: () => {
      if (!currentLayoutId) return;
      void ask.promptFor({
        title: "Rename this layout", label: "Name",
        defaultValue: currentLayout?.name ?? "", confirmLabel: "Rename",
      }).then((name) => {
      if (name === null) return;
      const id = currentLayoutId;
      const rename = () => chained(id, (base) => layoutStore.renameLayout(id, name, base))
        .then(adopt)
        .then(refreshLayouts);
      void rename().catch(async (e: Error) => {
        if (isLayoutNameTaken(e)) { onError(nameTaken(e, name)); return; }
        if (!isStaleRevision(e)) { onError(describeAction(e, "rename the layout")); return; }
        // R23 S4: the conflict is answered first, then the rename is made at
        // the revision that answer left — it used to be dropped in silence.
        await reloadAfterConflict(id);
        try { await rename(); }
        catch (again) {
          onError(isLayoutNameTaken(again) ? nameTaken(again, name) : describeAction(again, "rename the layout"));
        }
      });
      });
    },
    onDelete: (id: string) => {
      const target = layouts.find((x) => x.id === id);
      void ask.confirm({
        title: target ? `Delete “${target.name}”?` : "Delete this layout?",
        body: "The saved layout goes. Charts on screen stay as they are, and drawings stay with their "
          + "instruments.",
        confirmLabel: "Delete", tone: "danger",
      }).then((ok) => {
      if (!ok) return;
      void layoutStore.deleteLayout(id).then(async () => {
        if (id === currentLayoutId) { setCurrentLayoutId(null); forget(BASE_KEY); }
        // A deleted layout is not a recent one — otherwise its id sits in the
        // order forever, ranking a row that no longer exists.
        setRecents(layoutStore.forgetLayoutRecent(id));
        await refreshLayouts();
      }).catch(async (e: Error) => {
        onError(describeAction(e, "delete the layout"));
        await refreshLayouts();
      });
      });
    },
  }), [layouts, applyLayout, onRestored, saveNow, autosave, defaultName, freshState, flushBeforeLeaving,
    adoptCreated, onToast,
    workspaceState, currentLayout, currentLayoutId, refreshLayouts, onError, ask, chained, adopt, holdRevision,
    reloadAfterConflict]);
  // ⌘S / Ctrl+S saves the current layout, like TV.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (analysisViewCovers()) return; // R25: not while an analysis view covers the chart
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saveNow]);

  const saving = pending || inFlight > 0;
  const saveState: LayoutSaveState = !currentLayout ? (reconnecting ? "reconnecting" : "none")
    : autosaveError ? "failed"
      : saving ? "saving"
        : dirty ? "unsaved" : "saved";

  return {
    layouts, recents, currentId: currentLayoutId, setCurrentId: setCurrentLayoutId,
    autosave, dirty, autosaveError, saving, saveState, saveNow, refresh: refreshLayouts, handlers: layoutHandlers,
  };
}
