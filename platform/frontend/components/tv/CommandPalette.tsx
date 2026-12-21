"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { GROUPS, Icon } from "./DrawingToolbar";
import {
  buildCommands, rankCommands, readCommandRecents, recordCommandRecent, runCommand, sectionCommands,
  type Command, type CommandContext, type CommandHandlers, type CommandKind, type CommandViewLike,
} from "@/lib/commandPalette";
import { isInstrumentViewId, type InstrumentViewId } from "@/lib/analysis/workspace";
import { ViewGlyph } from "@/components/analysis/InstrumentViewSwitcher";
import { isMacPlatform } from "@/lib/shortcuts";
import { allNavLinks } from "@/lib/navigation";
import {
  DRAWING_FAVOURITES_EVENT, readDrawingFavourites, toggleDrawingFavourite,
} from "@/lib/drawingFavourites";

/**
 * "Search tool or function" — the workstation's command palette.
 *
 * TVP8. The reference has one, behind the magnifier beside the settings gear,
 * and the previous campaign's ledger recorded it as not-applicable. It is the
 * answer to a question this product asks more often than the reference does:
 * there are 87 drawing tools behind eight flyouts, 57 studies behind a browser,
 * 21 chart types behind one menu and about forty keyboard actions, and knowing
 * that "Fib wedge" exists is not the same as knowing which flyout it is in.
 *
 * The ranking lives in `lib/commandPalette.ts` and is tested there. This file
 * is the dialog: a field, a list, and the keyboard.
 */

const FAVOURITES_KEY = "tv.commandFavourites.v1";

/*
 * R23 S3: favourites in the account's own scope. Both keys are `tv.` keys,
 * which `lib/accountStorage` keeps per account on this device. A DRAWING's
 * star is the rail's own list (`lib/drawingFavourites`), so starring a tool
 * here puts it on the rail's favourites bar and the other way round; every
 * other command's star is this palette's list.
 */
function readCommandFavourites(): string[] {
  try {
    const raw = window.localStorage.getItem(FAVOURITES_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && !v.startsWith("drawing:")) : [];
  } catch { return []; }
}
const readFavourites = (): string[] => [
  ...readDrawingFavourites().map((tool) => `drawing:${tool}`), ...readCommandFavourites(),
];

const NO_VIEWS: readonly CommandViewLike[] = [];

/** A small glyph for the commands that are not drawing tools (theirs is the rail's own). */
function KindGlyph({ kind }: { kind: CommandKind }) {
  const path: Record<Exclude<CommandKind, "drawing">, React.ReactNode> = {
    indicator: <path d="M4 18l5-6 4 3 7-9" />,
    pattern: <><path d="M8 5v14M16 7v10" /><rect x="6" y="8" width="4" height="7" /><rect x="14" y="9" width="4" height="5" /></>,
    chartType: <><path d="M6 5v14M12 8v11M18 4v15" /></>,
    action: <path d="M13 3L5 14h6l-1 7 8-11h-6z" />,
    navigate: <path d="M5 12h13M13 6l6 6-6 6" />,
    dock: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 14h18" /></>,
    view: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M9 9v11" /></>,
  };
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "drawing" ? null : path[kind]}
    </svg>
  );
}

export function CommandPalette({
  open, onClose, handlers, context, views = NO_VIEWS,
}: {
  /** R25 OR-A: the focused listing's instrument views ("Instrument views" group); each row wears its own glyph. */
  views?: readonly CommandViewLike[];
  open: boolean;
  onClose: () => void;
  handlers: CommandHandlers;
  /** What can act right now — see `buildCommands`. */
  context: CommandContext;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [favourites, setFavourites] = useState<string[]>([]);
  /** R25: the empty query's first section — what this user actually ran last. */
  const [recents, setRecents] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const mac = isMacPlatform();
  /*
   * The two flags, not the object: the caller builds `context` inline, so a
   * dependency on its identity would rebuild all 165 commands on every render
   * of the chart page.
   */
  const { replayActive, drawingSelected } = context;
  const canNavigate = handlers.navigate !== undefined;
  const canView = handlers.view !== undefined;
  // Keyed by content, not identity: the caller derives the list on every render.
  const viewKey = views.map((v) => `${v.id}=${v.label}`).join("|");
  const commands = useMemo(
    () => buildCommands(GROUPS, mac, { replayActive, drawingSelected },
      canNavigate ? allNavLinks().filter((link) => link.href !== "/chart") : [], canView ? views : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `views` is represented by viewKey
    [mac, replayActive, drawingSelected, canNavigate, canView, viewKey]);
  const sections = useMemo(
    () => sectionCommands(rankCommands(commands, query, favourites), query, favourites, 80, recents),
    [commands, query, favourites, recents]);
  /** The rows in the order the cursor walks them — section by section, as drawn. */
  const results = useMemo(() => sections.flatMap((section) => section.rows), [sections]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    setFavourites(readFavourites());
    setRecents(readCommandRecents());
    // The field, not the first row: a palette exists to be typed into.
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    // The rail's star changes the same drawing list while this is open.
    const reload = () => setFavourites(readFavourites());
    window.addEventListener(DRAWING_FAVOURITES_EVENT, reload);
    return () => { window.clearTimeout(id); window.removeEventListener(DRAWING_FAVOURITES_EVENT, reload); };
  }, [open]);

  // A new query invalidates the cursor's position, not its intent.
  useEffect(() => { setCursor(0); }, [query]);

  // Keep the cursor row in view when it moves past the fold.
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${cursor}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [cursor]);

  const toggleFavourite = (command: Command): void => {
    if (command.kind === "drawing") {
      toggleDrawingFavourite(command.id.slice("drawing:".length));
      setFavourites(readFavourites());
      return;
    }
    const current = readCommandFavourites();
    const next = current.includes(command.id)
      ? current.filter((f) => f !== command.id)
      : [...current, command.id];
    try { window.localStorage.setItem(FAVOURITES_KEY, JSON.stringify(next)); }
    catch { /* private window: the palette still works, it just forgets */ }
    setFavourites(readFavourites());
  };

  const choose = (command: Command): void => {
    // Close first, so the dialog's focus restoration lands before the action
    // opens its own dialog or moves focus (a page, a panel, the ticket).
    onClose();
    setRecents(recordCommandRecent(command.id));
    runCommand(command, handlers);
  };

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === "Home" && results.length > 0 && e.target !== inputRef.current) {
      e.preventDefault(); setCursor(0);
    } else if (e.key === "End" && results.length > 0 && e.target !== inputRef.current) {
      e.preventDefault(); setCursor(results.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const command = results[cursor];
      if (command) choose(command);
    }
  };

  const activeId = results[cursor] ? `command-${results[cursor]!.id}` : undefined;
  let index = -1;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Search tool or function"
      /* R24b: the reference's palette is ~510 wide; its body is edge-to-edge
         (`!p-0` — a plain `p-0` loses to the Modal's own `px-5`). */
      /* R25 (3J): ONE height for every state (suggestions, results, none), so the
         dialog never jumps or re-centres as the user types; only the list scrolls. */
      panelClassName="!max-w-[520px] w-[min(520px,calc(100vw-32px))] !h-[min(560px,calc(100dvh-64px))]"
      contentClassName="!p-0 !overflow-hidden"
      sheet
    >
      <div onKeyDown={onKeyDown} className="flex h-full min-h-0 flex-col">
        {/* R24b: the reference's search row — borderless, full-bleed, a step
            above the sheet, a hairline above and below it; no field box. */}
        <div className="flex h-[44px] shrink-0 items-center gap-2.5 border-y border-border bg-ink/[0.025] px-5 max-sm:h-[52px]">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" className="shrink-0 text-ink-faint" aria-hidden="true">
            <circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Drawings, indicators, chart actions, pages…"
            aria-label="Search tool or function"
            data-dialog-search=""
            /* R25: a phone keyboard with a search key, no auto-capitalised first letter. */
            type="search"
            inputMode="search"
            enterKeyHint="go"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            aria-controls="command-palette-results"
            aria-activedescendant={activeId}
            className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[15px] text-ink shadow-none outline-none ring-0 placeholder:text-ink-faint"
          />
        </div>

        <div
          ref={listRef}
          id="command-palette-results"
          role="listbox"
          aria-label="Results"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2"
        >
          {results.length === 0 && (
            <div role="status" data-palette-state="no-results" className="px-6 py-10 text-center">
              <p className="text-[15px] text-ink">No tool or function matches “{query.trim()}”</p>
              <p className="mt-1.5 text-[13px] text-ink-faint">Try a drawing, a study or an action — “trend”, “rsi”, “replay”.</p>
            </div>
          )}
          {sections.map((section) => (
            <div key={section.group} role="group" aria-label={section.group}>
              <div className="px-5 pb-1.5 pt-4 text-[11px] font-medium uppercase tracking-wide text-ink-faint">
                {section.group}
              </div>
              {section.rows.map((command) => {
                index += 1;
                const at = index;
                const isFavourite = favourites.includes(command.id);
                return (
                  <div
                    key={command.id}
                    id={`command-${command.id}`}
                    data-index={at}
                    data-command={command.id}
                    role="option"
                    aria-selected={at === cursor}
                    onMouseMove={() => { if (at !== cursor) setCursor(at); }}
                    onClick={() => choose(command)}
                    /* The keyboard cursor is the HOVER grey, as the reference's palette draws it —
                       not the inverted chip a picker uses for "the value you are on" (R23 S3). */
                    className={`mx-1.5 flex min-h-[42px] cursor-pointer items-center gap-3 max-sm:min-h-[48px]
                      rounded-[var(--ts-workstation-radius,4px)] px-3.5 text-[15px] text-ink ${
                      at === cursor ? "bg-state-hover" : ""}`}
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={(e) => { e.stopPropagation(); toggleFavourite(command); }}
                      aria-label={isFavourite
                        ? `Remove ${command.label} from favourites`
                        : `Add ${command.label} to favourites`}
                      aria-pressed={isFavourite}
                      className={`-m-1.5 flex h-7 w-7 shrink-0 items-center justify-center hover:text-ink max-sm:h-9 max-sm:w-9 ${isFavourite ? "text-warn" : "text-ink-faint"}`}
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" strokeWidth="1.5"
                        fill={isFavourite ? "currentColor" : "none"} stroke="currentColor"
                        aria-hidden="true">
                        <path d="M12 3l2.6 5.6 6 .8-4.4 4.2 1.1 6.1L12 16.8 6.7 19.7l1.1-6.1L3.4 9.4l6-.8z" />
                      </svg>
                    </button>
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center" data-command-icon>
                      {command.kind === "drawing" && command.icon
                        ? <Icon name={command.icon} size={22} />
                        : command.kind === "view" && isInstrumentViewId(command.id.slice(5))
                          ? <ViewGlyph id={command.id.slice(5) as InstrumentViewId} size={18} />
                          : <KindGlyph kind={command.kind} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{command.label}</span>
                    {/* R25 (theme-3 #6): under Recent / Favourites / Suggested a row still names the group
                        it is filed under when searched, so "Chart settings" reads the same in both. */}
                    {query.trim() === "" && (
                      <span data-command-group className="shrink-0 text-[12px] text-ink-faint">{command.group}</span>
                    )}
                    {command.shortcut && (
                      <kbd className="shrink-0 font-sans text-[12px] tabular text-ink-faint">
                        {command.shortcut}
                      </kbd>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {/* R25 (3J): the empty state stays quiet — recent, favourites (or a few suggestions) and one line of help. */}
          {query.trim() === "" && (
            <p data-palette-state="empty" className="px-5 pb-2 pt-4 text-[13px] text-ink-faint">
              Type to search drawings, indicators, chart actions and pages.
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}
