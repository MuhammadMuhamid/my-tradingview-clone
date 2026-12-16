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
 * Saving is the one place a silent failure is unacceptable: a layout is an
 * arrangement a user made deliberately, and "Layout saved" when the request
 * failed means they close the tab believing it is safe (FE-13). Autosave is
 * the exception to interrupting — the user did not ask for that write and is
 * mid-work — so its failure is reported quietly in the layout menu instead.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import * as layoutStore from "./layouts";
import type { Layout, WorkspaceState } from "./layouts";
import { describeAction, type FailureCopy } from "./errorCopy";
import { isStaleRevision } from "./api";

/** What the person is told when a save met a newer copy saved elsewhere (review F1). */
export const LAYOUT_CHANGED_ELSEWHERE: FailureCopy = {
  headline: "This layout changed elsewhere; reloaded.",
  detail: "Another tab or a connected application saved this layout after this page read it. "
    + "The saved version is now on the chart; make your change again if you still want it.",
};

/** Said after "Keep mine": the person's workspace was written over the other copy. */
export const LAYOUT_KEPT_MINE = "Kept your version of this layout and saved it over the other change.";

/** JSON.stringify with recursively sorted keys — server JSONB reorders keys. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** What a saved layout puts on the chart: everything but its name and bookkeeping. */
function workspaceOf(l: Layout): string {
  const { id: _i, name: _n, updatedAt: _u, revision: _r, ...state } = l;
  return stableStringify(state);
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
  /** The focused pane has drifted from the saved layout. */
  dirty: boolean;
  autosaveError: string | null;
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
    onToast, onError } = input;
  const [layouts, setLayouts] = useState<Layout[]>([]);
  const [currentLayoutId, setCurrentLayoutId] = useState<string | null>(null);
  const [autosave, setAutosaveState] = useState(true);
  const [autosaveError, setAutosaveError] = useState<string | null>(null);
  /** TVP8 F-07: the order `RECENTLY USED` and `Open layout…` are drawn in. */
  const [recents, setRecents] = useState<string[]>([]);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentLayout = useMemo(
    () => layouts.find((l) => l.id === currentLayoutId) ?? null,
    [layouts, currentLayoutId]
  );

  const dirty = useMemo(() => {
    if (!currentLayout) return false;
    const { id: _i, name: _n, updatedAt: _u, revision: _r, ...saved } = currentLayout;
    return stableStringify(saved) !== stableStringify(workspaceState);
  }, [currentLayout, workspaceState]);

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
    const run = saveChain.current.then(() => {
      if (generation.current !== queuedAt) return null;
      return write(held.current.get(id) ?? layoutsRef.current.find((l) => l.id === id)?.revision);
    });
    saveChain.current = run.catch(() => undefined);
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
      if (!keepMine) { applyLayout(fresh, "restore"); onError(LAYOUT_CHANGED_ELSEWHERE); return; }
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
      onError(describeAction(e, "save the layout"));
    }
  }, [applyLayout, onError, onToast, holdRevision, ask, chained, adopt, refreshLayouts]);

  // Mount: import any pre-database layouts, sync deployment layouts, list them,
  // and restore the one the user left open.
  useEffect(() => {
    setAutosaveState(layoutStore.getAutosave());
    setRecents(layoutStore.getLayoutRecents());
    let live = true;
    (async () => {
      await layoutStore.migrateLegacyLayouts();
      await layoutStore.syncDeploymentLayouts();
      let all: Layout[] = [];
      try {
        all = await layoutStore.listLayouts();
      } catch { return; }
      if (!live) return;
      setLayouts(all);
      if (skipRestore) return;
      const curId = layoutStore.getCurrentLayoutId();
      const l = curId ? all.find((x) => x.id === curId) ?? null : null;
      if (l) {
        setCurrentLayoutId(l.id);
        holdRevision(l);
        applyLayout(l, "restore");
        onRestored();
      }
    })();
    return () => { live = false; };
  }, [skipRestore, applyLayout, onRestored, holdRevision]);

  // Autosave (debounced) when enabled and the workspace drifts from the layout.
  useEffect(() => {
    if (!autosave || !currentLayoutId || !dirty) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      if (resolving.current) return; // the person is answering a conflict; their answer saves
      // Autosave is the one place a failure should not interrupt: the user did
      // not ask for this write and is mid-work. It is still SAID, in the
      // layout menu's own state, rather than discarded.
      void chained(currentLayoutId, (base) => layoutStore.saveLayout(currentLayoutId, workspaceState, base))
        .then(adopt)
        .then(refreshLayouts)
        .then(() => setAutosaveError(null))
        .catch((e: Error) => {
          if (isStaleRevision(e)) { setAutosaveError(null); void reloadAfterConflict(currentLayoutId); return; }
          setAutosaveError(e.message);
        });
    }, 800);
    return () => { if (autosaveTimer.current) clearTimeout(autosaveTimer.current); };
  }, [autosave, currentLayoutId, dirty, workspaceState, refreshLayouts, chained, adopt, reloadAfterConflict]);


  // ⌘S / Ctrl+S saves the current layout, like TV.
  const saveNow = useCallback(async () => {
    try {
      if (currentLayoutId) {
        const saved = await chained(currentLayoutId,
          (base) => layoutStore.saveLayout(currentLayoutId, workspaceState, base));
        if (!saved) return; // superseded: the saved copy was reloaded meanwhile, and the person told
        adopt(saved);
        await refreshLayouts();
        setAutosaveError(null);
        onToast("Layout saved");
      } else {
        /*
         * TVP8 round two: the product's own dialog.
         *
         * All five of this hook's prompts and its delete confirm were native
         * browser sheets — the whole Layouts workflow. They survived the
         * campaign's sweep because the rule that forbids them scoped itself to
         * `app` and `components`, and this is `lib`.
         */
        const name = await ask.promptFor({
          title: "Save this layout", label: "Name", defaultValue: defaultName,
          confirmLabel: "Save",
        });
        if (name !== null) {
          const l = await layoutStore.createLayout(name, workspaceState);
          setCurrentLayoutId(l.id);
          await refreshLayouts();
          onToast("Layout saved");
        }
      }
    } catch (e) {
      if (currentLayoutId && isStaleRevision(e)) { await reloadAfterConflict(currentLayoutId); return; }
      // Previously this reported "Layout saved" whether or not anything was
      // saved, which is the one thing a save confirmation must never do.
      onError(describeAction(e, "save the layout"));
    }
  }, [currentLayoutId, workspaceState, defaultName, refreshLayouts, onToast, onError, ask, chained, adopt,
    reloadAfterConflict]);

  const layoutHandlers = useMemo(() => ({
    onSelect: (id: string) => {
      const l = layouts.find((x) => x.id === id);
      if (!l) return;
      layoutStore.setCurrentLayoutId(id);
      // TVP8 F-07: opening a layout is what makes it recent. The menu's
      // `RECENTLY USED` reads this order and the `Open layout…` dialog sorts
      // by it, so switching has to be the thing that writes it.
      setRecents(layoutStore.noteLayoutOpened(id));
      setCurrentLayoutId(id);
      holdRevision(l);
      applyLayout(l, "open");
      onRestored();
    },
    onSaveNow: () => { void saveNow(); },
    onToggleAutosave: () => {
      const next = !autosave;
      layoutStore.setAutosave(next);
      setAutosaveState(next);
    },
    onCreate: () => {
      void ask.promptFor({
        title: "New layout", label: "Name", defaultValue: defaultName, confirmLabel: "Create",
      }).then((name) => {
      if (name === null) return;
      void layoutStore.createLayout(name, workspaceState).then(async (l) => {
        setCurrentLayoutId(l.id);
        await refreshLayouts();
      }).catch((e) => onError(describeAction(e, "switch layout")));
      });
    },
    onCopy: () => {
      void ask.promptFor({
        title: "Copy this layout", label: "Name",
        defaultValue: `${currentLayout?.name ?? "Layout"} copy`, confirmLabel: "Copy",
      }).then((name) => {
      if (name === null) return;
      void layoutStore.createLayout(name, workspaceState).then(async (l) => {
        setCurrentLayoutId(l.id);
        await refreshLayouts();
      }).catch((e) => onError(describeAction(e, "create the layout")));
      });
    },
    onRename: () => {
      if (!currentLayoutId) return;
      void ask.promptFor({
        title: "Rename this layout", label: "Name",
        defaultValue: currentLayout?.name ?? "", confirmLabel: "Rename",
      }).then((name) => {
      if (name === null) return;
      void chained(currentLayoutId, (base) => layoutStore.renameLayout(currentLayoutId, name, base))
        .then(adopt)
        .then(refreshLayouts)
        .catch((e: Error) => isStaleRevision(e)
          ? reloadAfterConflict(currentLayoutId)
          : onError(describeAction(e, "rename the layout")));
      });
    },
    onDelete: (id: string) => {
      void ask.confirm({
        title: "Delete this layout?",
        body: "The charts it holds are not affected; only the saved arrangement goes.",
        confirmLabel: "Delete", tone: "danger",
      }).then((ok) => {
      if (!ok) return;
      void layoutStore.deleteLayout(id).then(async () => {
        if (id === currentLayoutId) setCurrentLayoutId(null);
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
  }), [layouts, applyLayout, onRestored, saveNow, autosave, defaultName,
    workspaceState, currentLayout, currentLayoutId, refreshLayouts, onError, ask, chained, adopt, holdRevision,
    reloadAfterConflict]);
  // ⌘S / Ctrl+S saves the current layout, like TV.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saveNow]);

  return {
    layouts, recents, currentId: currentLayoutId, setCurrentId: setCurrentLayoutId,
    autosave, dirty, autosaveError, saveNow, refresh: refreshLayouts, handlers: layoutHandlers,
  };
}
