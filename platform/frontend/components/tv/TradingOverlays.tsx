"use client";
import { useEdgeClamp } from "@/lib/useEdgeClamp";
import Link from "next/link";
import { useEffect, useRef } from "react";
import type { TradingOverlayItem, TradingOverlayPreferences, TradingOverlayResponse } from "@/lib/tradingOverlays";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";

const LABELS: Record<keyof TradingOverlayPreferences, string> = {
  activity: "Trading activity", activeOrders: "Active orders", positions: "Positions",
  manual: "Manual", automated: "Automated", paper: "Paper",
};

export function TradingOverlayMenu({ open, onOpen, value, onChange, data, loading, error,
  note = null, items, onSelect }: {
  open: boolean; onOpen: (open: boolean) => void; value: TradingOverlayPreferences;
  onChange: (value: TradingOverlayPreferences) => void;
  data: TradingOverlayResponse | null; loading: boolean; error: string | null; note?: string | null;
  items: readonly TradingOverlayItem[]; onSelect: (id: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const edgeClamp = useEdgeClamp(menuRef, open);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (!boxRef.current?.contains(event.target as Node)) onOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault(); onOpen(false); buttonRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown);
    menuItems(menuRef.current)[0]?.focus();
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpen]);
  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      moveMenuFocus(menuItems(menuRef.current), document.activeElement, event.key);
    }
  };
  const toggle = (key: keyof TradingOverlayPreferences) =>
    onChange({ ...value, [key]: !value[key] });
  return <div ref={boxRef} className="relative shrink-0">
    {/*
      `dialog`, not `menu`: what opens is a preferences panel — three
      checkboxes and a disclosure — and announcing it as a menu promises a
      screen-reader user `menuitem` children it does not have.
    */}
    <button ref={buttonRef} onClick={() => onOpen(!open)} aria-expanded={open} aria-haspopup="dialog"
      className={`flex h-11 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors md:h-7 ${
        open ? "text-ink" : "text-ink-muted hover:text-ink"
      }`} data-tooltip="Show my trades on chart"
      data-help="Choose which of your orders, positions and fills are marked on the chart. Display only: nothing here places or changes an order.">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M4 7h10M4 17h16M14 4v6M10 14v6" />
      </svg>
      {/* WS-01 (§12.1): it said "Overlays" / "Trading overlays". */}
      Show my trades on chart
      {/* accent-is-meaning: a count badge. */}
      {data && data.items.length > 0 && <span className="rounded-full bg-accent/15 px-1.5 text-[10px] font-semibold text-accent">{data.items.length}</span>}
    </button>
    {/*
      ── TVP8 round two: the last hand-rolled popover, and a wrong role ────

      `rounded-md border border-border bg-surface … shadow-xl` where every
      other popover says `.tvc-menu`. On the dark theme that is `#0f0f0f`
      against a `#1f1f1f` grammar — a popover darker than the bar it opens
      from, which is the opposite of the contract — under Tailwind's heaviest
      shadow instead of the measured `0 2px 4px`.

      The SURFACE is adopted and the padding moves inward, because this panel
      genuinely has no menu rows: it is three checkboxes and a disclosure, and
      `.tvc-menu`'s `6px 0` is for a list of 40px rows to sit in.

      Which is also why it is a `group` and not a `menu`. ARIA's `menu` expects
      `menuitem` / `menuitemcheckbox` children, and these are
      `<label><input type="checkbox">`. Calling it a menu promised a screen
      reader a structure that was never there — the styling was the visible
      half of a claim that was wrong in both directions. Arrow-key roving
      still works; it just no longer lies about what it is roving over.
    */}
    {open && <div ref={menuRef} role="group" aria-label="Trading overlay visibility" onKeyDown={onMenuKeyDown}
      style={edgeClamp}
      className="tvc-menu absolute right-0 top-full z-50 mt-1 w-[min(19rem,calc(100vw-1rem))]">
      <div className="p-3">
      <div className="flex items-start justify-between gap-3">
        <div><p className="text-xs font-semibold text-ink">Show my trades on chart</p>
          <p className="mt-0.5 text-[11px] leading-4 text-ink-faint">Display preferences only. No chart execution.</p></div>
        {loading && <span role="status" className="text-[11px] text-ink-faint">Loading…</span>}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {(Object.keys(LABELS) as Array<keyof TradingOverlayPreferences>).map((key) => <label key={key}
          className="flex min-h-11 cursor-pointer items-center gap-2 rounded border border-border px-2 text-xs text-ink-muted hover:bg-state-hover">
          <input type="checkbox" checked={value[key]} onChange={() => toggle(key)} />{LABELS[key]}
        </label>)}
      </div>
      {note && !error && <p className="mt-2 text-[11px] text-ink-muted">{note}</p>}
      {error && <p role="alert" className="mt-2 rounded border border-down/30 bg-down/10 px-2 py-1.5 text-[11px] text-down">{error}</p>}
      {items.length > 0 && <details className="mt-2 border-t border-border pt-2">
        <summary className="cursor-pointer text-xs text-ink-muted">Evidence in range ({items.length})</summary>
        <div className="mt-1 max-h-44 overflow-y-auto">
          {items.map((item) => <button key={item.id} onClick={() => { onSelect(item.id); onOpen(false); }}
            className="flex min-h-11 w-full items-center justify-between gap-2 border-b border-border/60 px-1 text-left text-[11px] last:border-b-0 hover:bg-state-hover">
            <span className="min-w-0 truncate text-ink">{item.source} · {item.side ?? "POSITION"}</span>
            <span className={item.environment === "PAPER" ? "shrink-0 text-warn" : "shrink-0 text-ink-faint"}>{item.environment}</span>
          </button>)}
        </div>
      </details>}
      {data?.truncated && <p className="mt-2 rounded border border-warn/30 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
        This range reached the server rendering bound; shown evidence is explicitly truncated.
      </p>}
      </div>
    </div>}
  </div>;
}

const ID_LABELS: Record<string, string> = {
  manualOrderId: "Manual order", manualPositionId: "Manual position", requestId: "Request",
  clientOrderId: "Client order", exchangeOrderId: "Exchange order", executionId: "Execution",
  alertId: "Alert", paperFillId: "Paper fill", realizedPnlId: "Realization",
  deploymentId: "Deployment", strategyId: "Strategy", configId: "Config",
};

export function TradingOverlayDetails({ item, onClose }: {
  item: TradingOverlayItem; onClose: () => void;
}) {
  const time = item.eventTime ?? item.observedAt;
  return <aside aria-label="Selected trading overlay evidence"
    className="fixed bottom-16 left-2 right-2 z-30 max-h-[55%] overflow-auto rounded-md border border-border bg-surface/95 p-3 shadow-xl backdrop-blur sm:absolute sm:bottom-2 sm:right-auto sm:w-[390px]">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap gap-1.5 text-[10px] font-semibold">
          <span className="rounded border border-border px-1.5 py-0.5 text-ink">{item.source}</span>
          <span className={`rounded border px-1.5 py-0.5 ${item.environment === "PAPER" ? "border-warn/40 text-warn" : "border-border text-ink-muted"}`}>{item.environment}</span>
          {item.side && <span className="rounded border border-border px-1.5 py-0.5 text-ink-muted">{item.side}</span>}
          <span className="rounded border border-border px-1.5 py-0.5 text-ink-muted">{item.evidenceClass === "CURRENT_AUTHORITATIVE_STATE" ? "CURRENT STATE" : "HISTORICAL EVENT"}</span>
        </div>
        <h2 className="mt-1.5 text-sm font-semibold text-ink">{item.evidenceKind.replaceAll("_", " ")}</h2>
      </div>
      <button onClick={onClose} aria-label="Close overlay details" className="flex h-11 w-11 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-state-hover hover:text-ink md:h-8 md:w-8">×</button>
    </div>
    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
      <div><dt className="text-ink-faint">Price</dt><dd className="tabular text-ink">{item.price.toLocaleString(undefined, { maximumFractionDigits: 8 })}</dd></div>
      <div><dt className="text-ink-faint">Quantity</dt><dd className="tabular text-ink-muted">{item.quantity ?? "Unknown"}</dd></div>
      <div className="col-span-2"><dt className="text-ink-faint">{item.eventTime ? "Original event time" : "Observed current state"}</dt>
        <dd className="text-ink-muted">{time ? new Date(time).toLocaleString() : "Unknown"}</dd></div>
      {item.state && <div><dt className="text-ink-faint">State</dt><dd className="uppercase text-ink-muted">{item.state.replaceAll("_", " ")}</dd></div>}
      <div><dt className="text-ink-faint">Completeness</dt><dd className="text-ink-muted">{item.completeness}</dd></div>
    </dl>
    <p className="mt-2 border-t border-border pt-2 text-[11px] leading-4 text-ink-muted">{item.detail}</p>
    {(item.provenance.strategy || item.provenance.deploymentId) && <p className="mt-1.5 break-words text-[11px] text-ink-faint">
      {item.provenance.strategy ? `Strategy ${item.provenance.strategy.name ?? item.provenance.strategy.key ?? item.provenance.strategy.id}` : ""}
      {item.provenance.config ? ` · Config ${item.provenance.config.name ?? item.provenance.config.id}` : ""}
      {item.provenance.deploymentId ? ` · Deployment ${item.provenance.deploymentId}` : ""}
    </p>}
    {Object.keys(item.identifiers).length > 0 && <details className="mt-2 text-[11px] text-ink-faint">
      <summary className="cursor-pointer py-1 text-ink-muted">Exact identifiers</summary>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 rounded border border-border/70 p-2">
        {Object.entries(item.identifiers).map(([key, value]) => <div className="contents" key={key}>
          <dt>{ID_LABELS[key] ?? key}</dt><dd className="break-all font-mono text-ink-muted">{value}</dd>
        </div>)}
      </dl>
    </details>}
    <div className="mt-2 flex flex-wrap gap-3 border-t border-border pt-2 text-xs">
      {/* WS-01 (U-03, Flow 6): each link opens the thing it names. */}
      <Link href="/journal" className="inline-flex min-h-11 items-center underline text-ink-muted hover:text-ink">Open Journal</Link>
      {item.provenance.deploymentId && <Link href={`/trading?timeline=${encodeURIComponent(item.provenance.deploymentId)}`}
        className="inline-flex min-h-11 items-center underline text-ink-muted hover:text-ink">Open automation</Link>}
    </div>
  </aside>;
}
