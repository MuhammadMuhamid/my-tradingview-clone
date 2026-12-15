"use client";
import { useEdgeClamp } from "@/lib/useEdgeClamp";
import { useEffect, useRef, useState } from "react";
import { useExclusivePopover } from "@/lib/useExclusivePopover";
import { SYNC_LABELS, type SyncOptions } from "@/lib/paneSync";
import { TOOL_BUTTON } from "@/components/tv/toolbarChrome";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";
import { PlusGlyph } from "@/components/ui";

/**
 * Which properties the charts in this layout follow from one another.
 *
 * Each row is an independent toggle, because the useful combinations are not
 * nested — syncing the crosshair while keeping several different timeframes is
 * the whole point of a multi-chart layout.
 *
 * ── Only what works appears here ───────────────────────────────────────────
 *
 * Every switch changes behaviour. That is worth stating because it was not
 * true: four of the five used to be decorative, writing state nothing read
 * (see `lib/paneSync` for what was wrong and what replaced it). The list is
 * `SYNC_LABELS` and nothing else, so a switch cannot be added to this menu
 * without a mechanism behind it.
 *
 * There is deliberately no "drawings" switch, even though TradingView has one.
 * Drawings in this product are stored per SYMBOL, not per pane, so every chart
 * showing the same instrument already shows the same drawings and a toggle
 * would either do nothing or promise a per-pane isolation the store cannot
 * provide. The footnote says so rather than leaving a conspicuous gap.
 */
const COMMON_SYNC: ReadonlyArray<keyof SyncOptions> = ["symbol", "crosshair"];

export function SyncMenu({
  value, onChange, disabled = false,
}: {
  value: SyncOptions;
  onChange: (next: SyncOptions) => void;
  /** Only one pane in the layout, so there is nothing to synchronise with. */
  disabled?: boolean;
}) {
  // One popover open at a time across the whole toolbar — these menus
  // hang off buttons a few pixels apart, so two open at once overlap and
  // compete for the same clicks. See `lib/popoverGroup`.
  const [open, setOpen] = useExclusivePopover("pane-sync");
  const boxRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const edgeClamp = useEdgeClamp(menuRef, open);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onEsc);
    };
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

  const activeCount = SYNC_LABELS.filter((o) => value[o.id]).length;
  /*
   * Symbol and crosshair are what a multi-chart layout is for day to day;
   * interval, time and date-range sync are real but rare. The rare three sit
   * under Advanced, opened automatically when one of them is already on so a
   * switch that is doing something is never out of sight.
   */
  const common = SYNC_LABELS.filter((o) => COMMON_SYNC.includes(o.id));
  const advanced = SYNC_LABELS.filter((o) => !COMMON_SYNC.includes(o.id));
  const [showAdvanced, setShowAdvanced] = useState(advanced.some((o) => value[o.id]));

  return (
    <div ref={boxRef} className="relative">
      <button
        ref={buttonRef}
        onClick={() => setOpen(!open)}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={disabled
          ? "Sync across charts — unavailable with one chart"
          : `Sync across charts — ${activeCount} of ${SYNC_LABELS.length} on`}
        data-tooltip={disabled ? "Sync — add a second chart to synchronise it" : "Sync across charts"}
        data-help="Choose what every chart in this layout follows together: symbol, timeframe, crosshair, time and visible date range."
        className={`${TOOL_BUTTON} disabled:opacity-40 ${
          open ? "text-ink" : "text-ink-muted hover:text-ink"
        }`}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M4 8h11a4 4 0 010 8H9" /><path d="M7 5L4 8l3 3" />
        </svg>
        <span className="hidden 2xl:inline">Sync</span>
        {/* accent-is-meaning: a count badge — how many sync axes are on. The
            control itself uses `.tvc-control` for its own open state. */}
        {!disabled && activeCount > 0 && (
          <span className="rounded-full bg-accent px-1.5 text-[10px] font-semibold text-white">
            {activeCount}
          </span>
        )}
      </button>

      {open && (
        <div ref={menuRef} role="menu" aria-label="Sync across charts" onKeyDown={onMenuKeyDown}
          style={edgeClamp}
          className="absolute right-0 top-full z-50 w-[300px] tvc-menu">
          <div className="px-3 pb-1 pt-2">
            <div className="text-[10px] uppercase tracking-wide text-ink-faint">
              Sync across charts
            </div>
            <p className="mt-0.5 text-[11px] leading-tight text-ink-faint">
              Applies to every chart in this layout, not just the focused one.
            </p>
          </div>
          {[...common, ...(showAdvanced ? advanced : [])].map((o) => {
            const on = value[o.id];
            return (
              <button
                key={o.id}
                role="switch"
                aria-checked={on}
                onClick={() => onChange({ ...value, [o.id]: !on })}
                className="tvc-menu-row w-full gap-3 px-2.5 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-ink">
                    {o.label}
                    {/*
                      The state in words as well as in the switch's position:
                      a pill that is simply a different colour when on is state
                      told by colour alone.
                    */}
                    {/* accent-is-meaning: the word echoes the switch beside it,
                        which is accent by the same universal convention. */}
                    <span className={`ml-1.5 text-[10px] font-semibold uppercase tracking-wide ${
                      on ? "text-accent" : "text-ink-faint"
                    }`}>
                      {on ? "On" : "Off"}
                    </span>
                  </span>
                  <span className="block text-[11px] leading-tight text-ink-faint">{o.help}</span>
                </span>
                {/* A switch, not a checkbox: these are continuing states. */}
                <span
                  aria-hidden
                  // accent-is-meaning: a SWITCH track.
                  className={`relative h-[18px] w-[32px] shrink-0 rounded-full transition-colors ${
                    on ? "bg-accent" : "bg-border"
                  }`}
                >
                  <span
                    className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-all ${
                      on ? "left-[16px]" : "left-[2px]"
                    }`}
                  />
                </span>
              </button>
            );
          })}
          {!showAdvanced && (
            <button
              type="button"
              onClick={() => setShowAdvanced(true)}
              aria-expanded={false}
              className="tvc-menu-row w-full gap-2 px-2.5 text-left text-[13px] text-ink-muted hover:text-ink"
            >
              <PlusGlyph />
              Advanced — {advanced.map((o) => o.label.toLowerCase()).join(", ")}
            </button>
          )}
          <p className="border-t border-border px-3 py-2 text-[11px] leading-tight text-ink-faint">
            Drawings are stored per instrument, so every chart on the same symbol already shares
            them — there is nothing to switch.
          </p>
        </div>
      )}
    </div>
  );
}
