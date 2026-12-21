"use client";
import { useEdgeClamp } from "@/lib/useEdgeClamp";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { Modal } from "@/components/Modal";
import { useExclusivePopover } from "@/lib/useExclusivePopover";
import { LAYOUT_RECENTS_SHOWN, orderByRecents, type Layout } from "@/lib/layouts";
import type { LayoutSaveState } from "@/lib/useSavedLayouts";
import { TOOL_BUTTON, TOOL_CARET_BUTTON, TOOL_CARET_GLYPH } from "@/components/tv/toolbarChrome";
import { displayTicker } from "@/lib/instrument";
import { isMacPlatform } from "@/lib/shortcuts";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";
import { MenuGlyphIcon, MenuMark } from "@/components/tv/ContextMenu";

/**
 * The saved layout this workspace is on, and what can be done with it.
 *
 * ── What changed and why ───────────────────────────────────────────────────
 *
 * The trigger said the layout's name and appended a bare "•" when the
 * workspace had drifted from it. That dot is the entire difference between
 * "your work is on the server" and "your work is only in this tab", and it was
 * a single character with no label, no tooltip and no announcement. The state
 * is now a save CLOUD that is always on the bar, badged when the workspace is
 * ahead of what is stored and warn-tinted when autosave is failing, and the
 * sentence behind it — Saved / Unsaved changes / Saving… / Not saved /
 * Autosave failing — is the button's tooltip, its accessible name and the
 * menu's header rather than a second line of copy on the primary row.
 *
 * The control is split the way TradingView's is: a name button that saves,
 * and a 24px caret that opens this menu. One button doing both meant the only
 * way to write your changes was to open a menu and find "Save layout" in it.
 *
 * "Make a copy…" and "Create new layout…" were collapsed into one "Save as…"
 * row once, on the grounds that both prompt for a name and both write the
 * CURRENT workspace to a new record. TVP8 R1c-11 measured the reference and
 * found both rows, in separate groups — because they answer different
 * questions ("keep this arrangement and a copy of it" against "start a new
 * arrangement"), and "Save as…" answers neither out loud. Both are back, each
 * on the handler it always had.
 *
 * Opening a different layout while this one has unsaved changes now asks
 * first. Nothing is overwritten either way — the danger is the opposite one,
 * losing the drift you have not saved — and it is silent without this.
 *
 * This component decides nothing about persistence: `lib/useSavedLayouts` owns
 * the writes, the autosave and the authority over what a layout is.
 */
/**
 * The glyphs the reference draws in this menu's left gutter.
 *
 * F-05: through the SHARED mark column — an 18px glyph in a 28px box, the
 * contract's one rule for every menu row's mark. These were 15px glyphs in an
 * 18px gutter of this menu's own, the one menu in the product that had kept a
 * second size. The rows that carry no glyph still draw the box, which is what
 * keeps the labels in one column.
 */
const COPY_GLYPH = <MenuGlyphIcon name="copy" />;
const RENAME_GLYPH = <MenuGlyphIcon name="rename" />;
const OPEN_GLYPH = <MenuGlyphIcon name="folder" />;
const NEW_GLYPH = <MenuGlyphIcon name="newLayout" />;

export function LayoutMenu({
  layouts, recents = [], currentId, autosave, dirty, autosaveError, saveState, browseSignal = 0,
  onSelect, onSaveNow, onToggleAutosave, onCreate, onCopy, onRename, onDelete, onDownload,
}: {
  /**
   * R23 S4: the hook's own answer — it knows whether a save is waiting out
   * the debounce or on the wire, which `dirty` alone cannot say. Optional for
   * callers that only have `dirty`.
   */
  saveState?: LayoutSaveState;
  /** R23 S4: a change opens `Open layout…` — the function search's door to it. */
  browseSignal?: number;
  layouts: Layout[];
  /**
   * Layout ids most-recently-opened first (TVP8 F-07).
   *
   * The menu draws the first four; `Open layout…` shows the rest. Empty on a
   * device that has not switched yet, which falls back to most-recently-saved.
   */
  recents?: string[];
  currentId: string | null;
  autosave: boolean;
  dirty: boolean;
  /**
   * Last autosave failure, or null.
   *
   * Autosave writes without being asked, so a failure must not interrupt with a
   * toast — but it must not be silent either. A user who believes autosave is
   * on stops saving deliberately, so an autosave that has quietly stopped
   * working loses more work than one that was never enabled.
   */
  autosaveError: string | null;
  onSelect: (id: string) => void;
  onSaveNow: () => void;
  onToggleAutosave: () => void;
  onCreate: () => void;
  onCopy: () => void;
  onRename: () => void;
  onDelete: (id: string) => void;
  onDownload: () => void;
}) {
  // One popover open at a time across the whole toolbar — these menus
  // hang off buttons a few pixels apart, so two open at once overlap and
  // compete for the same clicks. See `lib/popoverGroup`.
  const [open, setOpen] = useExclusivePopover("saved-layouts");
  /** `Open layout…` — the whole library, searchable (TVP8 F-07). */
  const [browseOpen, setBrowseOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ask = useAsk();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const edgeClamp = useEdgeClamp(menuRef, open);
  const current = layouts.find((l) => l.id === currentId) ?? null;
  /*
   * F-07: the library in recents order — lately opened first, then by how
   * recently each was written. The menu takes the head of it; the dialog
   * searches all of it.
   */
  const ordered = useMemo(() => orderByRecents(layouts, recents), [layouts, recents]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return ordered;
    return ordered.filter((l) => `${l.name} ${displayTicker(l.symbol)} ${l.interval}`
      .toLowerCase().includes(q));
  }, [ordered, query]);
  /*
   * The cap printed beside `Save layout` (R1c-11).
   *
   * `useSavedLayouts` binds `metaKey || ctrlKey` + S, so both platforms
   * genuinely have the chord and the cap has to name the right one — a menu
   * that prints ⌘S to a Windows user is advertising a key they do not have.
   */
  const saveCap = isMacPlatform() ? "⌘S" : "Ctrl+S";

  const firstSignal = useRef(browseSignal);
  useEffect(() => {
    if (browseSignal === firstSignal.current) return;
    firstSignal.current = browseSignal;
    setQuery("");
    setBrowseOpen(true);
  }, [browseSignal]);

  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, setOpen]);

  useEffect(() => {
    if (open) menuItems(menuRef.current)[0]?.focus();
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      moveMenuFocus(menuItems(menuRef.current), document.activeElement, e.key);
    }
  };

  /**
   * The one sentence about where this workspace's arrangement currently lives.
   *
   * R23 S4: five states, each true: Saved, Unsaved changes (autosave off),
   * Saving… (only while a save is actually waiting or on the wire — it used to
   * say "Saving…" for any drift with autosave on, including while autosave was
   * failing), Not saved (a failed save, automatic or manual) and, with no
   * layout, Not saved as a layout.
   */
  const state: LayoutSaveState = saveState ?? (!current ? "none" : autosaveError ? "failed"
    : dirty ? (autosave ? "saving" : "unsaved") : "saved");
  const status: { label: string; tone: string; help: string } = state === "failed"
    ? {
      label: autosave ? "Autosave failing" : "Not saved",
      tone: "text-warn",
      help: `The last save failed: ${autosaveError ?? "the server did not answer"}. ${autosave
        ? "Autosave tries again on its own; Save layout tries now." : "Save layout tries again."} `
        + "Until then the changes are in this browser only.",
    }
    : state === "reconnecting"
      ? {
        label: "Reconnecting…",
        tone: "text-ink-muted",
        help: "The saved layouts could not be read just now and are being retried. The layout left open here comes back on its own; nothing is saved until then.",
      }
    : state === "none"
      ? {
        label: "Not saved",
        tone: "text-ink-faint",
        help: "This workspace is not stored as a named layout yet. Save layout names and stores it.",
      }
      : state === "saving"
        ? { label: "Saving…", tone: "text-ink-muted", help: "Autosave is writing these changes." }
        : state === "unsaved"
          ? {
            label: "Unsaved changes",
            tone: "text-warn",
            help: `“${current?.name ?? ""}” on the server is behind this workspace. Save layout writes it.`,
          }
          : { label: "Saved", tone: "text-ink-faint", help: `“${current?.name ?? ""}” matches this workspace.` };
  const showCloud = state === "unsaved" || state === "saving" || state === "failed";

  /**
   * Opening another layout replaces the focused chart's state. When the current
   * one has drift that autosave will not write, say so before discarding it.
   */
  const selectLayout = async (id: string, name: string): Promise<void> => {
    if (id !== currentId && dirty && !autosave && current) {
      const ok = await ask.confirm({
        title: `“${current.name}” has unsaved changes`,
        body: `Opening “${name}” discards them. Cancel, then Save layout first if you want to keep them.`,
        confirmLabel: `Discard and open “${name}”`, tone: "danger",
      });
      if (!ok) return;
    }
    onSelect(id);
    setOpen(false);
  };

  /*
   * One 32px verb row (R1c-11).
   *
   * The reference's manage-layouts menu is a CONTEXT menu — a list of verbs
   * you already know the names of — and it runs at 32px, not at the 40px
   * dropdown pitch. Three of its rows carry a glyph in the left gutter and two
   * carry a hotkey cap at the right; the rest carry neither, and the column
   * they share is what makes the list scannable.
   */
  const Item = ({ onClick, children, disabled = false, glyph, cap }: {
    onClick: () => void;
    children: React.ReactNode;
    disabled?: boolean;
    glyph?: React.ReactNode;
    cap?: string;
  }) => (
    <button
      role="menuitem"
      onClick={() => { if (!disabled) { setOpen(false); onClick(); } }}
      disabled={disabled}
      /* F-05: the context menu's own geometry — box 8px in, label 4px after. */
      className="tvc-menu-row w-full gap-1 px-2 text-left text-sm text-ink disabled:opacity-40"
    >
      <MenuMark>{glyph}</MenuMark>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {cap !== undefined && (
        <span className="shrink-0 text-[12px] text-ink-faint">{cap}</span>
      )}
    </button>
  );

  return (
    <div data-layout-menu="" className="group relative flex min-w-0 items-center">
      {/*
        The name, then the save state as a cloud, then a caret of its own.
        TradingView's shape, and the reason for it is not decoration: three
        different questions were being answered by one button. WHICH layout am
        I in (the name), IS IT SAFE (the cloud), and WHAT ELSE CAN I DO (the
        menu) — and the first of those was `hidden 2xl:inline`, so on a 1440
        screen the control was a nameless grid icon. The name is the only thing
        here a user can recognise their workspace by, so it is the part that
        stays.

        The status WORD moved off the bar. "UNSAVED CHANGES" set in 10px caps
        beside the name is a second sentence competing with the name itself,
        and the same fact is already carried by the cloud's badge, by the
        tooltip, by the accessible name and by the menu's own header. A word on
        the primary row is the most expensive place to say it and the least
        readable.
      */}
      <button
        onClick={() => { if (state !== "saved") onSaveNow(); }}
        /*
          `!shrink` over TOOL_BUTTON's `shrink-0`: the name is the toolbar
          row's one absorber (`TOOLBAR_OVERFLOW_FROM`), so a long name or a
          multi-pane Sync cell truncates the name instead of pushing ⋯ off
          the edge. With room to spare nothing shrinks and nothing moves.
        */
        className={`${TOOL_BUTTON} min-w-0 !shrink`}
        data-tooltip={`${current?.name ?? "Unnamed layout"} — ${status.label}. ${status.help}`}
        data-help="The saved layout you are working in: charts, drawings and indicators. Click to save it when it has unsaved changes."
        aria-label={`Saved layout — ${current?.name ?? "Unnamed"}, ${status.label}`}
      >
        {/* R1c-19: the 18.9px line box the interval chips use. `text-sm`'s own
            20px box put the layout name's caps at y=13 where every other word
            on the row sits at 15. */}
        <span className="hidden min-w-0 max-w-[160px] truncate text-sm font-normal leading-[18.9px] sm:inline">
          {current?.name ?? "Unnamed"}
        </span>
        {/*
          ── TVP8 R1b-06: the cloud is a STATE, not a permanent glyph ───────
          The cloud carries the state as a SHAPE — a dot badge when the
          workspace is ahead of what is stored, warn-tinted when autosave is
          failing — and clicking writes it. What it must not do is sit on the
          bar when there is nothing to say: measured on the reference, a saved
          layout at rest reads `M SR strategy ⌄` and no cloud, and ours drew a
          22px outline cloud in the most-looked-at part of the right group at
          all times. So it is drawn when there IS drift or an error, and
          otherwise only while the pointer is on the group — which is where a
          user reaching to save would be looking anyway.
        */}
        <span
          className={`relative shrink-0 items-center ${
            // R25: below `sm` the name is hidden, so the cloud is the control's
            // only glyph (the phone ⋯ row showed a lone caret without it).
            showCloud ? "flex" : "hidden group-hover:flex max-sm:flex"
          } ${state === "failed" ? "text-warn" : ""}`}
          aria-hidden="true"
          data-save-state={state}
        >
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor"
            strokeWidth="1" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 18.5H17.2a4 4 0 0 0 .3-7.6 6 6 0 0 0-11.4-1.3 4.6 4.6 0 0 0 .9 8.9z" />
          </svg>
          {(state === "unsaved" || state === "saving" || state === "failed") && (
            <span className="absolute left-1/2 top-[11px] h-[5px] w-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-current" />
          )}
        </span>
      </button>

      {/*
        The second half of the split control. 24px, its own accessible name,
        and it is the element the menu's Escape handler returns focus to —
        because it is the element that opened it.
      */}
      {/*
        R1c-11: the caret owns the positioning context.

        The menu is anchored `left-0` to THIS box rather than to the group, so
        it opens at the caret's own left edge as the reference's does. Anchored
        to the group it would start at the layout NAME's left edge, and the
        name's width is the user's own — the menu would move whenever they
        renamed their workspace.
      */}
      <div data-layout-caret="" className="relative flex shrink-0 items-center">
        <button
          ref={buttonRef}
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Manage layouts"
          /* R25: a tap on the ⋯ row's NAME opens this menu, not the save button. */
          data-overflow-primary=""
          data-tooltip="Manage layouts"
          data-help="Open, create, copy, rename, download or delete saved layouts, and turn autosave on or off."
          className={TOOL_CARET_BUTTON}
        >
          {/* the shared 8×4 ink caret — the interval and style controls' own */}
          <svg width={TOOL_CARET_GLYPH.width} height={TOOL_CARET_GLYPH.height}
            viewBox={TOOL_CARET_GLYPH.viewBox} fill="none" stroke="currentColor"
            strokeWidth={TOOL_CARET_GLYPH.stroke} strokeLinecap="round"
            strokeLinejoin="round" aria-hidden="true">
            <path d={TOOL_CARET_GLYPH.d} />
          </svg>
        </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          {/*
            ── TVP8 R1c-11 / R8: the box, and where it hangs ────────────────

            R23 S4: 216 wide, not 201 — "Download chart data…" is a working
            row now and truncated to "Download chart dat…" at 201.

            `tradingview/layouts-menu-1440-dark.png` +
            `measurements/tv-layouts-menu-20260914.md`: [1106,40,201,523] — 201
            wide, its LEFT edge on the caret's left edge, 2px under the 38px
            bar, 32px rows, 12px hotkey caps.

            Ours was 288 wide with `right-0`, so it hung 264px to the LEFT of
            the caret that opened it, and it opened with a two-line header —
            `Unnamed layout / Not saved — …` — that is the name button's own
            tooltip printed twice. A menu is a list of things you can do; a
            paragraph at the top of one is a paragraph in the way of them.
          */}
          <div ref={menuRef} role="menu" aria-label="Saved layouts" onKeyDown={onMenuKeyDown}
            style={edgeClamp}
            className="tvc-menu tvc-menu--compact absolute left-0 top-full z-40 mt-[2px] w-[216px]">
            {/* R23 S4: enabled with no layout too — a first save asks for a name. */}
            <Item onClick={onSaveNow} cap={saveCap}>Save layout</Item>
            <button
              onClick={onToggleAutosave}
              role="switch"
              aria-checked={autosave}
              className="tvc-menu-row w-full gap-1 px-2 text-left text-sm text-ink"
            >
              <MenuMark />
              {/*
                R1c-11: the switch says it, so the word does not.

                This row carried an accent `ON` / `OFF` badge BESIDE the switch
                track that already reports the same state: the accent colour
                spent twice on one fact, on a row the reference draws as a
                label and a track. An autosave failure is still said, because
                that is a different fact and a silent one.
              */}
              <span className="min-w-0 flex-1">
                <span className="block truncate">Autosave</span>
                {autosaveError && (
                  <span className="mt-0.5 block truncate text-[11px] font-normal text-warn">
                    Last autosave failed: {autosaveError}
                  </span>
                )}
              </span>
              {/* accent-is-meaning: a SWITCH track. */}
              <span className={`relative h-4 w-8 shrink-0 rounded-full transition-colors ${autosave ? "bg-accent" : "bg-border"}`}>
                <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${autosave ? "left-[18px]" : "left-0.5"}`} />
              </span>
            </button>

            <div role="separator" className="tvc-menu-sep" />

            {/*
              `Make a copy…`, which is what `Save as…` always did: write the
              CURRENT workspace to a new record and open it. The reference's
              name for the operation is the honest one — nothing is being saved
              somewhere else, a copy is being made.
            */}
            <Item onClick={current ? onCopy : onCreate} glyph={COPY_GLYPH}>Make a copy…</Item>
            <Item onClick={onRename} disabled={!current} glyph={RENAME_GLYPH}>Rename…</Item>
            {/*
              R23 S4: the focused chart's loaded bars as a labelled CSV
              (`lib/chartDataExport`). Not tied to a saved layout: the data is
              the chart's, not the layout's. There is no `Share layout` row —
              layouts are private, and a switch that shares nothing would be a
              dead control.
            */}
            <Item onClick={onDownload}>Download chart data…</Item>

            <div role="separator" className="tvc-menu-sep" />

            <Item onClick={onCreate} glyph={NEW_GLYPH}>Create new layout…</Item>

            {/*
              ── TVP8 F-07: RECENTLY USED is FOUR, in recents order ───────────

              This listed every saved layout, in whatever order the server
              returned them. For a user with a dozen that is not a recents
              list — it is the whole library, unsorted, inside a dropdown. The
              reference shows the last four OPENED and puts the rest behind
              `Open layout…`, which is the row underneath.
            */}
            {ordered.length > 0 && (
              <>
                <div className="tvc-menu-heading">Recently used</div>
                <div className="max-h-[240px] overflow-y-auto">
                  {ordered.slice(0, LAYOUT_RECENTS_SHOWN).map((l) => (
                    <div key={l.id} className="group flex items-center">
                      <button
                        role="menuitem"
                        onClick={() => void selectLayout(l.id, l.name)}
                        aria-current={l.id === currentId ? "true" : undefined}
                        data-active={l.id === currentId ? "true" : undefined}
                        /*
                          ── R8: the row was BROKEN, not merely wrong ────────

                          `.tvc-menu-row` is `display:flex; align-items:center`,
                          and this row's two lines were plain `<div>`s — so
                          they became flex COLUMNS side by side: the name was
                          squeezed to 42px and wrapped one word per line, and
                          the subtitle ran 294px wide out of a 288px menu.
                          `flex-col` and a `min-w-0 truncate` on each line is
                          the whole repair, and it is why the pitch below is a
                          real 48px rather than whatever the wrap produced.
                        */
                        className="tvc-menu-row !min-h-[48px] min-w-0 flex-1 flex-col items-start justify-center gap-0 px-2.5 text-left"
                      >
                        <span className="w-full truncate text-sm">{l.name}</span>
                        {/*
                          R8: `displayTicker`, never the canonical id.

                          This subtitle printed `instrument:v1:BINANCE:spot:…`
                          — the id policy's single prohibition (contract §5),
                          in the menu a user opens to recognise their own
                          workspaces by.
                        */}
                        <span className="w-full truncate text-[12px] text-ink-faint">
                          {displayTicker(l.symbol)}, {l.interval}
                        </span>
                      </button>
                      {ordered.length > 1 && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            /*
                              R8: close FIRST, then ask.

                              `onDelete` opens a confirm dialog, and it was
                              being opened underneath this menu's own
                              click-away overlay — so the reviewer's two
                              deletions "closed the menu and deleted nothing".
                              The confirmation is `useSavedLayouts`' and is
                              unchanged; what changed is that the menu is out
                              of the way before it appears.
                            */
                            setOpen(false);
                            onDelete(l.id);
                          }}
                          /*
                            F-05: the row's trailing action is the shared
                            mark too — an 18px glyph in a 28px box. It was a
                            12px × in a 20px box, the smallest target on the
                            menu and the one that deletes something.
                          */
                          data-menu-action=""
                          className="mr-1 hidden h-7 w-7 shrink-0 items-center justify-center rounded text-ink-faint hover:text-down focus-visible:flex group-hover:flex"
                          data-tooltip={`Delete “${l.name}”`}
                          aria-label={`Delete the layout “${l.name}”`}
                        >
                          <MenuGlyphIcon name="close" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <div role="separator" className="tvc-menu-sep" />
              </>
            )}
            {/*
              The door to the rest. Present even with nothing saved, because
              "you have no layouts" is something the dialog can say and a
              missing row cannot — and disabled, because there is nothing to
              open and a dialog listing nothing is a dead end with a title.
            */}
            <Item
              onClick={() => { setQuery(""); setBrowseOpen(true); }}
              disabled={layouts.length === 0}
              glyph={OPEN_GLYPH}
            >
              Open layout…
            </Item>
          </div>
        </>
      )}
      </div>

      <Modal
        open={browseOpen}
        onClose={() => setBrowseOpen(false)}
        title="Open layout"
        panelClassName="!max-w-[520px]"
      >
        <label className="block">
          <span className="sr-only">Search saved layouts</span>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search layouts"
            className="h-[34px] w-full rounded border border-control-border bg-surface-2 px-2 text-sm text-ink outline-none placeholder:text-ink-faint"
          />
        </label>
        <div className="mt-2 max-h-[360px] overflow-y-auto">
          {matches.length === 0 && (
            <p className="py-6 text-center text-[12px] text-ink-faint">
              {layouts.length === 0
                ? "No layouts saved yet. Make a copy… writes this workspace to one."
                : "No saved layout matches that search."}
            </p>
          )}
          {matches.map((l) => (
            <button
              key={l.id}
              onClick={() => { setBrowseOpen(false); void selectLayout(l.id, l.name); }}
              aria-current={l.id === currentId ? "true" : undefined}
              data-layout-row={l.id}
              className={`flex w-full items-center gap-3 rounded px-2 py-2 text-left hover:bg-state-hover ${
                l.id === currentId ? "bg-state-active" : ""}`}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink">{l.name}</span>
                {/* R8: `displayTicker`, never the canonical id. */}
                <span className="block truncate text-[12px] text-ink-faint">
                  {displayTicker(l.symbol)}, {l.interval}
                </span>
              </span>
              <span className="shrink-0 text-[11px] tabular text-ink-faint">
                {new Date(l.updatedAt).toLocaleDateString()}
              </span>
            </button>
          ))}
        </div>
      </Modal>
    </div>
  );
}
