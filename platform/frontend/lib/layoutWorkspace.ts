/**
 * Reading and writing the arrangement a saved layout carries.
 *
 * ── Why this is separate ───────────────────────────────────────────────────
 *
 * TVP8: a saved layout held a symbol, a timeframe, a strategy and its
 * parameters — and its own docstring claimed it "snapshots the whole
 * workspace". It carried neither the studies nor the pane grid. The pieces
 * already have owners — `lib/workspace.ts` persists the panes,
 * `lib/native/storage.ts` the built-in studies, `lib/indicators.ts` the Pine
 * studies, `lib/paneSync.ts` the sync choices — so this collects and restores
 * what those own rather than defining a second view model.
 *
 * ── R23 S4: what a layout holds, and what it deliberately does not ─────────
 *
 *   IN the layout: every pane's exact instrument (canonical id, so the venue
 *   is part of it), interval, chart type, chart settings, price scale,
 *   comparison, moving averages and study-stack arrangement; the preset and
 *   its pane order; which pane is focused or maximised; each pane's built-in
 *   AND Pine studies with their inputs and styles; the five sync choices.
 *
 *   NOT in the layout:
 *   - the visible range. Where a chart is scrolled is a fact about this
 *     screen; a layout opens on the latest bars, and a reload of the same
 *     browser keeps the window it was left on (`PaneViewport`, device-local);
 *   - the docks (side panel, bottom panel, drawing rail) — this screen's
 *     furniture, like the split fractions in `ChartWorkspace`;
 *   - drawings. They belong to the INSTRUMENT, are shared by every pane and
 *     layout showing it and sync per account on their own. A layout reaches
 *     them through its panes' instruments. TVP8 also wrote a drawing snapshot
 *     back on open, which silently deleted drawings made since in any other
 *     layout on the same instrument — and synced that deletion to every
 *     device. Old records still carry a `drawings` key; it is never applied.
 *
 * Focus and maximise are restored when a layout is opened but are not, on
 * their own, an unsaved change: clicking a chart is not editing a layout.
 *
 * ── What it does NOT do ────────────────────────────────────────────────────
 *
 * It does not validate. Every read below goes back through the owner's own
 * normaliser, which is total by construction: a record this build cannot
 * understand restores what it can and drops the rest. A layout from a newer
 * build must degrade, never throw.
 */
import { loadStoredNative, nativeStorageKey, saveStoredNative } from "./native/storage";
import { indicatorStorageKey, loadStored as loadStoredPine, saveStored as saveStoredPine } from "./indicators";
import { notePaneLocalEdit } from "./chartStateSync";
import { DEFAULT_SYNC, saveSync, type SyncOptions } from "./paneSync";
import { parseWorkspace, WORKSPACE_STORAGE_KEY, type ChartWorkspace } from "./workspace";
import type { LayoutWorkspace } from "./layouts";

/** Every pane scope a workspace holds, so studies are collected per pane. */
function scopesOf(workspace: ChartWorkspace | null): string[] {
  return workspace ? workspace.panes.map((pane) => pane.id) : [];
}

/** The pane record as it currently stands, or null when there is none to read. */
function readStoredPanes(): unknown {
  try {
    const raw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
    return raw === null ? null : JSON.parse(raw);
  } catch { return null; }
}

/** The pane record without the device-local visible range (see the header). */
function withoutViewports(panes: unknown): unknown {
  if (!panes || typeof panes !== "object" || !Array.isArray((panes as { panes?: unknown }).panes)) return panes;
  const record = panes as { panes: unknown[] };
  return {
    ...record,
    panes: record.panes.map((pane) => {
      if (!pane || typeof pane !== "object") return pane;
      const { viewport: _viewport, ...rest } = pane as Record<string, unknown>;
      return rest;
    }),
  };
}

/** A valid sync record merged onto the defaults, or null. */
export function layoutSync(held: LayoutWorkspace | undefined): SyncOptions | null {
  const raw = held?.sync;
  if (!raw || typeof raw !== "object") return null;
  const out: SyncOptions = { ...DEFAULT_SYNC };
  for (const key of Object.keys(DEFAULT_SYNC) as (keyof SyncOptions)[]) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

/**
 * Collect the arrangement currently on screen.
 *
 * `panes` is the LIVE workspace when the page passes it (R23 S4: the page now
 * recomputes this whenever the workspace, a study or a sync choice changes, so
 * an edit to the arrangement is an unsaved change and autosave writes it).
 * Without it the stored record is read, which is what a reload would restore.
 */
export function captureLayoutWorkspace(
  live: { panes?: ChartWorkspace | null; sync?: SyncOptions } = {},
): LayoutWorkspace | undefined {
  if (typeof window === "undefined") return undefined;
  const panes: unknown = withoutViewports(live.panes ?? readStoredPanes());
  const workspace = parseWorkspace(panes);
  const studies: Record<string, unknown> = {};
  const pine: Record<string, unknown> = {};
  for (const scope of scopesOf(workspace)) {
    const stored = loadStoredNative(scope);
    if (stored.length > 0) studies[scope] = stored;
    const scripts = loadStoredPine(scope);
    if (scripts.length > 0) pine[scope] = scripts;
  }
  if (panes === null && Object.keys(studies).length === 0 && Object.keys(pine).length === 0
    && !live.sync) return undefined;
  return { panes, studies, pine, ...(live.sync ? { sync: live.sync } : {}) };
}

/**
 * Do two pane records describe the same workspace?
 *
 * Compared through `parseWorkspace` rather than as text: a layout's copy has
 * round-tripped through a `jsonb` column, which does not preserve key order.
 * Two unreadable records are the same answer, not a difference.
 */
function sameWorkspace(a: unknown, b: unknown): boolean {
  return JSON.stringify(parseWorkspace(a)) === JSON.stringify(parseWorkspace(b));
}

/** Write one study list through `write`, reporting whether what is stored changed. */
function replaceScope(read: () => unknown, write: () => void): boolean {
  const before = JSON.stringify(read());
  write();
  return JSON.stringify(read()) !== before;
}

/**
 * Put a layout's arrangement back.
 *
 * Returns whether anything the mounted page read ONCE changed — the pane
 * record, or a pane's built-in or Pine studies — because the page has to
 * reload for those to take effect. "Changed", not "was written": answering
 * "restored" for a record that already holds exactly this reloads into the
 * same restore forever (Phase 2).
 *
 * A pane in the layout with no stored studies gets an EMPTY list, so opening a
 * layout never shows another layout's studies on a pane of the same id. Pine
 * studies are only touched by a record that carries them (saved since R23), so
 * an older layout leaves them as they are.
 */
export function restoreLayoutWorkspace(held: LayoutWorkspace | undefined): boolean {
  if (typeof window === "undefined" || !held) return false;
  let changed = false;
  const panes = parseWorkspace(held.panes);
  const scopes = (record: unknown): string[] => [...new Set([
    ...scopesOf(panes),
    ...(record && typeof record === "object" ? Object.keys(record as Record<string, unknown>) : []),
  ])];

  if (held.studies && typeof held.studies === "object") {
    for (const scope of scopes(held.studies)) {
      const list = (held.studies as Record<string, unknown>)[scope] ?? [];
      if (!Array.isArray(list)) continue;
      try {
        // Through the owner's own writer, so the stored shape stays its
        // business and a malformed row is dropped by its reader on the way out.
        if (replaceScope(() => loadStoredNative(scope), () => saveStoredNative(list as never, scope))) {
          changed = true;
          notePaneLocalEdit(scope, "native");
        }
      } catch { /* one unreadable scope must not lose the others */ }
    }
  }

  if (held.pine && typeof held.pine === "object") {
    for (const scope of scopes(held.pine)) {
      const list = (held.pine as Record<string, unknown>)[scope] ?? [];
      if (!Array.isArray(list)) continue;
      try {
        if (replaceScope(() => loadStoredPine(scope), () => saveStoredPine(list as never, scope))) {
          changed = true;
          notePaneLocalEdit(scope, "pine");
        }
      } catch { /* likewise */ }
    }
  }

  const sync = layoutSync(held);
  if (sync) saveSync(sync);

  if (held.panes && typeof held.panes === "object") {
    try {
      const current = readStoredPanes();
      const next = withoutViewports(held.panes);
      if (!sameWorkspace(current, next)) {
        window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(next));
        changed = true;
      }
    } catch { /* private window: the symbol and timeframe still restore */ }
  }
  return changed;
}

/**
 * What a layout's arrangement IS, for "has this changed since it was saved?".
 *
 * Canonical (sorted keys, through `parseWorkspace`) because one side has been
 * through `jsonb`. Focus, maximise and the visible range are left out — see
 * the header — and so are empty study lists, which an older record omitted
 * and a newer one may carry: both mean "no studies".
 */
export function layoutFingerprint(held: LayoutWorkspace | undefined): unknown {
  if (!held) return null;
  const panes = parseWorkspace(withoutViewports(held.panes));
  const nonEmpty = (record: unknown): Record<string, unknown> | null => {
    if (!record || typeof record !== "object") return null;
    const out: Record<string, unknown> = {};
    for (const [scope, list] of Object.entries(record as Record<string, unknown>)) {
      if (Array.isArray(list) && list.length > 0) out[scope] = list;
    }
    return out;
  };
  return {
    panes: panes ? { presetId: panes.presetId, panes: panes.panes.map(({ viewport: _v, ...rest }) => rest) } : null,
    studies: nonEmpty(held.studies),
    // Absent on a record saved before R23: that is "not recorded", which must
    // not read as a change against a browser that has none either.
    pine: nonEmpty(held.pine) ?? {},
    sync: layoutSync(held),
  };
}

/** Study scopes a layout holds, for the tests and for a caller clearing first. */
export function layoutStudyScopes(held: LayoutWorkspace | undefined): string[] {
  if (!held?.studies || typeof held.studies !== "object") return [];
  return Object.keys(held.studies as Record<string, unknown>)
    .map((scope) => nativeStorageKey(scope));
}

/** Pine scopes a layout holds. */
export function layoutPineScopes(held: LayoutWorkspace | undefined): string[] {
  if (!held?.pine || typeof held.pine !== "object") return [];
  return Object.keys(held.pine as Record<string, unknown>).map((scope) => indicatorStorageKey(scope));
}
