"use client";
/**
 * The keyboard shortcuts, listed from the table that implements them.
 *
 * ── Why it reads the table ─────────────────────────────────────────────────
 *
 * A hand-written list of shortcuts is a list that is wrong within two changes,
 * and wrong in the worst direction: it advertises keys that do nothing and
 * omits keys that do. This renders `BINDINGS` itself, so the sheet cannot
 * describe a shortcut the product does not have, and a shortcut added to the
 * table appears here without anyone remembering to add it.
 *
 * The modifier is shown as the platform's own — ⌘ on a Mac, Ctrl elsewhere —
 * because a sheet that says "Ctrl+Z" on a Mac is telling the reader to press a
 * key combination that does nothing.
 */
import { useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/Modal";
import { BINDINGS, isMacPlatform, type Binding } from "@/lib/shortcuts";

const GROUP_ORDER: Binding["group"][] = [
  "Chart", "Drawing tools", "Edit", "Navigation", "Replay", "Workspace",
];

/** How one binding is written, as separate key caps (⌘ ⇧ Z), and as one string for search. */
export function keyParts(binding: Binding, mac: boolean): string[] {
  const parts: string[] = [];
  if (binding.mod) parts.push(mac ? "⌘" : "Ctrl");
  // Option before Shift, the way a Mac writes ⌥⇧R.
  if (binding.alt) parts.push(mac ? "⌥" : "Alt");
  if (binding.shift) parts.push(mac ? "⇧" : "Shift");
  parts.push(prettyKey(binding.key));
  return parts;
}

function prettyKey(key: string): string {
  switch (key) {
    case " ": return "Space";
    case "ArrowLeft": return "←";
    case "ArrowRight": return "→";
    case "Escape": return "Esc";
    case "Delete": return "Del";
    case "Backspace": return "⌫";
    default: return key.length === 1 ? key.toUpperCase() : key;
  }
}

interface SheetRow { label: string; keys: string[][]; group: Binding["group"]; replayOnly: boolean }

/**
 * Rows from the table, one per ACTION (Redo is ⌘⇧Z and ⌘Y — one row, both
 * caps). A chordless action is not a shortcut and is left out (TVP8): the
 * function search offers those.
 */
export function shortcutRows(mac: boolean): SheetRow[] {
  const rows: SheetRow[] = [];
  for (const binding of BINDINGS) {
    if (binding.chordless) continue;
    const existing = rows.find((row) => row.label === binding.label && row.group === binding.group);
    if (existing) existing.keys.push(keyParts(binding, mac));
    else rows.push({ label: binding.label, keys: [keyParts(binding, mac)], group: binding.group,
      replayOnly: binding.replayOnly === true });
  }
  return rows;
}

/**
 * R23 D7: a compact, searchable, grouped reference — not the dense two-column
 * page it was. Each group is a collapsible section (open by default; a search
 * opens every group with a match and hides the rest), each row a description
 * and its key caps. Built from `BINDINGS`, the table the keyboard handler and
 * the function search read, so it can only list shortcuts that work, with the
 * platform's own modifiers. Escape or Close returns focus where it was.
 */
export function ShortcutsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  // After mount, so the server-rendered markup and the first client render
  // agree; the platform is only knowable in the browser.
  const [mac, setMac] = useState(false);
  useEffect(() => { setMac(isMacPlatform()); }, []);
  const [query, setQuery] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { if (open) { setQuery(""); setClosed(new Set()); } }, [open]);

  const rows = useMemo(() => shortcutRows(mac), [mac]);
  const q = query.trim().toLowerCase();
  const groups = useMemo(() => GROUP_ORDER.map((group) => ({
    group,
    rows: rows.filter((row) => row.group === group && (!q
      || row.label.toLowerCase().includes(q) || group.toLowerCase().includes(q)
      || row.keys.some((key) => key.join("").toLowerCase().includes(q)))),
  })).filter((entry) => entry.rows.length > 0), [rows, q]);
  const timeframeMatches = !q || /time|frame|interval|minute|hour|day|number/.test(q);

  const toggle = (group: string) => setClosed((current) => {
    const next = new Set(current);
    if (next.has(group)) next.delete(group); else next.add(group);
    return next;
  });

  return (
    <Modal open={open} onClose={onClose} title="Keyboard shortcuts"
      panelClassName="w-[min(520px,calc(100vw-32px))]">
      <div className="-mt-1 mb-3 flex items-center gap-2 rounded border border-border bg-surface-2 px-2">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          className="shrink-0 text-ink-faint" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus
          aria-label="Search shortcuts" placeholder="Search shortcuts"
          data-dialog-search="" className="h-8 min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint" />
      </div>
      <div className="max-h-[min(60dvh,520px)] space-y-1 overflow-y-auto pr-1">
        {groups.map(({ group, rows: groupRows }) => {
          const expanded = q !== "" || !closed.has(group);
          const id = `shortcut-group-${group.replace(/\s+/g, "-").toLowerCase()}`;
          return (
            <section key={group} data-shortcut-group={group}>
              <h3>
                <button type="button" aria-expanded={expanded} aria-controls={id}
                  onClick={() => toggle(group)}
                  className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-muted hover:bg-state-hover">
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"
                    className={`shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}>
                    <path d="M3.5 2l3 3-3 3" stroke="currentColor" strokeWidth="1.4" fill="none" />
                  </svg>
                  {group}
                  <span className="font-normal normal-case tracking-normal text-ink-faint">{groupRows.length}</span>
                </button>
              </h3>
              {expanded && (
                <dl id={id} className="pb-1">
                  {groupRows.map((row) => (
                    <div key={row.label} data-shortcut-row={row.label}
                      className="flex min-h-7 items-center justify-between gap-3 px-1 pl-[22px]">
                      <dt className="min-w-0 flex-1 truncate text-[13px] text-ink">
                        {row.label}
                        {row.replayOnly && <span className="text-ink-faint"> · during Replay</span>}
                      </dt>
                      <dd className="flex shrink-0 items-center gap-1.5">
                        {row.keys.map((key) => (
                          <span key={key.join("+")} className="flex items-center gap-0.5" aria-label={key.join(mac ? "" : "+")}>
                            {key.map((cap) => (
                              <kbd key={cap}
                                className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-surface-2 px-1 font-sans text-[11px] leading-none text-ink-muted">
                                {cap}
                              </kbd>
                            ))}
                          </span>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          );
        })}
        {timeframeMatches && (
          <section data-shortcut-group="Timeframe" className="px-1 pt-1">
            <h3 className="py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-muted">Timeframe</h3>
            <p className="pl-[18px] text-[13px] text-ink-muted">
              Type a number and press Enter — <span className="text-ink">15</span> for 15 minutes,{" "}
              <span className="text-ink">1h</span> for an hour, <span className="text-ink">1d</span> for a
              day. Only timeframes this installation serves are accepted.
            </p>
          </section>
        )}
        {groups.length === 0 && !timeframeMatches && (
          <p role="status" className="px-1 py-4 text-center text-sm text-ink-muted">No shortcut matches “{query}”.</p>
        )}
      </div>
      <p className="mt-3 border-t border-border pt-2 text-xs text-ink-faint">
        Shortcuts never fire while you type in a field, a text area, a dropdown or the Pine editor.
        Anything else is in <span className="text-ink-muted">Search tool or function</span> ({mac ? "⌘K" : "Ctrl+K"}).
      </p>
    </Modal>
  );
}
