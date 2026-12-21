"use client";
/**
 * R25 — the list of trades as a workbench: every exit leg the run recorded,
 * sortable by any figure, filterable to winners / losers, one leg selectable
 * (click, or ↑ / ↓) and inspected beside the table — its entry, its exit, its
 * size, fees, P&L, the other legs of the same entry, the bar-based run-up and
 * adverse move — with "Show on chart" where the page can scroll the chart.
 *
 * Nothing here is computed beyond the run's own rows: P&L, cumulative, size
 * and excursions are the engine's; the commission is `tradeFees` from the
 * fills at the run's rate (as the CSV export); the % is `tradeNetPct` (net of
 * costs over what the leg's entry cost). Shared by the chart's Strategy
 * Tester and the Research run page (`StrategyReportView` view="trades").
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Empty, Segmented } from "@/components/ui";
import { fmtNum, fmtPct, fmtPrice, fmtQty, signClass } from "@/lib/format";
import { tradeNetPct } from "@/lib/backtestFigures";
import { tradeFees } from "@/lib/tradeExport";
import { durationText, unreliableExcursionLegs, type ExcursionAllowance } from "@/lib/strategyReport";
import type { Trade } from "@/lib/types";

/** Rows past which the table renders only what is in view; the row height it assumes (px). */
export const VIRTUAL_FROM = 300;
const ROW_H = 31;
const CARD_H = 52;

type SortKey = "no" | "entry" | "exit" | "pnl" | "pct" | "held" | "runup" | "adverse" | "qty";
type Filter = "all" | "win" | "loss";

/** "2026-03-21 14:00" — the report's times are UTC, as its windows are. */
export function utcMinute(ms: number | null): string {
  return ms === null ? "—" : new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

const held = (t: Trade): number | null => (t.exitTime === null ? null : t.exitTime - t.entryTime);

function sortValue(t: Trade, k: SortKey): number {
  switch (k) {
    case "no": return t.tradeNo;
    case "entry": return t.entryTime;
    case "exit": return t.exitTime ?? Number.POSITIVE_INFINITY;
    case "pnl": return t.pnl ?? Number.NEGATIVE_INFINITY;
    case "pct": return tradeNetPct(t) ?? Number.NEGATIVE_INFINITY;
    case "held": return held(t) ?? Number.POSITIVE_INFINITY;
    case "runup": return t.runUpPct ?? Number.NEGATIVE_INFINITY;
    case "adverse": return t.drawdownPct ?? Number.NEGATIVE_INFINITY;
    case "qty": return Math.abs(t.qty);
  }
}

export function TradeWorkbench({ trades, commissionPct, currency, excursionAllowance = null, selected, onSelect,
  onShowOnChart, wide = true, actions, phone = false }: {
  /** R25 review (phones): each leg as a two-line card instead of a 14-column table. */
  phone?: boolean;
  trades: readonly Trade[];
  commissionPct: number | null;
  currency: string | null;
  excursionAllowance?: ExcursionAllowance | null;
  /** The selected leg's trade number (as a string key), or null. */
  selected: string | null;
  onSelect: (key: string | null) => void;
  /** Scroll the chart to this trade (the chart page only). */
  onShowOnChart?: (t: Trade) => void;
  /** Room for the inspector beside the table (else it sits above it). */
  wide?: boolean;
  /** Extra controls at the right of the toolbar (the CSV export). */
  actions?: ReactNode;
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "no", dir: 1 });
  const [filter, setFilter] = useState<Filter>("all");
  const tableRef = useRef<HTMLDivElement>(null);
  /*
   * R25 (owner: large trade lists must render smoothly): past VIRTUAL_FROM
   * rows only the rows in view (plus a margin) are in the DOM, with spacer
   * rows keeping the scroll height exact. Every row is still there to sort,
   * filter, step through and export; nothing is sampled or dropped.
   */
  const [view, setView] = useState({ top: 0, height: 600 });
  const withheld = useMemo(() => unreliableExcursionLegs(trades, excursionAllowance), [trades, excursionAllowance]);
  const hasShort = trades.some((t) => t.direction === "short");
  /* R25 re-review: with the inspector open beside the table, the columns it already shows (qty, fees, excursions) step aside. */
  const lean = wide && selected !== null;
  const rows = useMemo(() => {
    const xs = trades.filter((t) => filter === "all" || (filter === "win" ? (t.pnl ?? 0) > 0 : t.exitTime !== null && (t.pnl ?? 0) <= 0));
    return [...xs].sort((a, b) => (sortValue(a, sort.key) - sortValue(b, sort.key)) * sort.dir || a.tradeNo - b.tradeNo);
  }, [trades, filter, sort]);
  const sel = selected === null ? null : trades.find((t) => String(t.tradeNo) === selected) ?? null;

  const virtual = rows.length > VIRTUAL_FROM;
  // The selected row stays in view (a click on the curve selects a row far down).
  useEffect(() => {
    if (!selected) return;
    const box = tableRef.current;
    if (!box) return;
    if (virtual) {
      const at = rows.findIndex((t) => String(t.tradeNo) === selected);
      if (at < 0) return;
      const h = phone ? CARD_H : ROW_H;
      const y = at * h;
      if (y < box.scrollTop || y + h * 2 > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, y - box.clientHeight / 2);
      return;
    }
    const row = box.querySelector<HTMLElement>(`[data-trade-row="${selected}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [selected, virtual, rows, phone]);

  if (trades.length === 0) return <Empty>No trades in this backtest.</Empty>;

  const step = (d: 1 | -1): void => {
    if (rows.length === 0) return;
    const at = sel ? rows.findIndex((t) => t.tradeNo === sel.tradeNo) : -1;
    const next = rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? 0 : at + d))]!;
    onSelect(String(next.tradeNo));
  };
  const th = (label: string, key: SortKey | null, right = false, title?: string) => {
    const on = key !== null && sort.key === key;
    return (
      <th scope="col" className={`sticky top-0 z-10 bg-plot px-2 py-2 font-medium ${right ? "text-right" : "text-left"}`}
        aria-sort={on ? (sort.dir === 1 ? "ascending" : "descending") : undefined} title={title}>
        {key === null ? label : (
          <button type="button" onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : key === "no" || key === "entry" || key === "exit" ? 1 : -1 }))}
            className={`inline-flex items-center gap-1 hover:text-ink ${on ? "text-ink" : ""}`}>
            {label}
            <span aria-hidden="true" className={`text-[9px] ${on ? "" : "opacity-0"}`}>{sort.dir === 1 || !on ? "▲" : "▼"}</span>
          </button>
        )}
      </th>
    );
  };
  const wins = trades.filter((t) => (t.pnl ?? 0) > 0).length;
  const closed = trades.filter((t) => t.exitTime !== null).length;
  const unreliable = "Not reliably recorded for this trade (computed before the engine counted the exit bar)";
  const rowH = phone ? CARD_H : ROW_H;
  const first = virtual ? Math.max(0, Math.floor(view.top / rowH) - 20) : 0;
  const last = virtual ? Math.min(rows.length, Math.ceil((view.top + view.height) / rowH) + 20) : rows.length;
  const shown = virtual ? rows.slice(first, last) : rows;

  const table = (
    <div ref={tableRef} tabIndex={0} role="region" aria-label="List of trades table"
      onScroll={virtual ? (e) => { const el = e.currentTarget; setView({ top: el.scrollTop, height: el.clientHeight }); } : undefined}
      data-virtual={virtual ? "on" : undefined}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); step(e.key === "ArrowDown" ? 1 : -1); }
        if (e.key === "Escape") onSelect(null);
      }}
      className="min-h-0 overflow-x-auto overflow-y-auto rounded-md border border-border focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-strong">
      <table className={`w-full whitespace-nowrap text-[12.5px] tabular ${lean ? "min-w-[640px]" : "min-w-[960px]"}`} data-trade-table="">
        <thead>
          <tr className="border-b border-border text-xs text-ink-muted">
            {th("#", "no")}
            {hasShort && th("Side", null)}
            {th("Entry (UTC)", "entry")}
            {th("Exit (UTC)", "exit")}
            {th("Signal", null, false, "The exit's reason, as the strategy named it")}
            {th("P&L", "pnl", true, "Net of commission, slippage and spread")}
            {th("P&L %", "pct", true, "Net of costs, over what this leg's entry cost")}
            {!lean && th("Cumulative", null, true)}
            {th("Entry price", null, true)}
            {th("Exit price", null, true)}
            {!lean && th("Qty", "qty", true)}
            {!lean && commissionPct !== null && th("Fees", null, true, "Commission on this leg's entry share and its exit, from the fills")}
            {th("Held", "held", true)}
            {!lean && th("Run-up", "runup", true, "Bar-based: the best price reached while held, % above entry")}
            {!lean && th("Adverse", "adverse", true, "Bar-based: the worst price reached while held, % below entry")}
          </tr>
        </thead>
        <tbody>
          {virtual && first > 0 && <tr aria-hidden="true" style={{ height: first * ROW_H }} />}
          {shown.map((t) => {
            const open = t.exitTime === null;
            const pct = tradeNetPct(t);
            const isSel = sel?.tradeNo === t.tradeNo;
            const bad = withheld.has(t.tradeNo);
            return (
              <tr key={t.tradeNo} data-trade-row={t.tradeNo} aria-selected={isSel} style={virtual ? { height: ROW_H } : undefined}
                onClick={() => onSelect(isSel ? null : String(t.tradeNo))}
                className={`cursor-pointer border-b border-border/50 ${isSel ? "bg-state-active" : "hover:bg-state-hover"} ${open ? "bg-warn/5" : ""}`}>
                <td className="px-2 py-1.5 text-ink-faint">
                  <span className={`mr-2 inline-block h-3 w-0.5 rounded-full align-middle ${open ? "bg-warn" : (t.pnl ?? 0) > 0 ? "bg-up" : (t.pnl ?? 0) < 0 ? "bg-down" : "bg-ink-faint"}`} aria-hidden="true" />
                  {t.tradeNo}
                </td>
                {hasShort && <td className="px-2 py-1.5 capitalize text-ink-muted">{t.direction}</td>}
                <td className="px-2 py-1.5 text-ink-muted">{utcMinute(t.entryTime)}</td>
                <td className="px-2 py-1.5 text-ink-muted">{open ? "—" : utcMinute(t.exitTime)}</td>
                <td className="px-2 py-1.5">
                  {open
                    ? <span className="rounded bg-warn/15 px-1.5 py-0.5 text-xs font-medium text-warn">OPEN</span>
                    : <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-muted">{t.exitReason ?? "—"}</span>}
                </td>
                <td className={`px-2 py-1.5 text-right font-medium ${signClass(t.pnl)}`}>{t.pnl === null ? "—" : `${t.pnl > 0 ? "+" : ""}${fmtNum(t.pnl)}`}</td>
                <td className={`px-2 py-1.5 text-right ${signClass(pct)}`}>{fmtPct(pct)}</td>
                {!lean && <td className={`px-2 py-1.5 text-right ${signClass(t.cumProfit)}`}>{fmtNum(t.cumProfit)}</td>}
                <td className="px-2 py-1.5 text-right">{fmtPrice(t.entryPrice)}</td>
                <td className="px-2 py-1.5 text-right">{open ? "—" : fmtPrice(t.exitPrice)}</td>
                {!lean && <td className="px-2 py-1.5 text-right text-ink-muted">{fmtQty(t.qty)}</td>}
                {!lean && commissionPct !== null && <td className="px-2 py-1.5 text-right text-ink-muted">{open ? "—" : fmtNum(tradeFees(t, commissionPct))}</td>}
                <td className="px-2 py-1.5 text-right text-ink-muted">{durationText(held(t))}</td>
                {!lean && <td className="px-2 py-1.5 text-right text-ink-muted" data-excursion-cell="" title={bad ? unreliable : undefined}>{bad || t.runUpPct === null ? "—" : `+${fmtNum(t.runUpPct)}%`}</td>}
                {!lean && <td className="px-2 py-1.5 text-right text-ink-muted" data-excursion-cell="" title={bad ? unreliable : undefined}>{bad || t.drawdownPct === null ? "—" : `${fmtNum(-Math.abs(t.drawdownPct))}%`}</td>}
              </tr>
            );
          })}
          {virtual && last < rows.length && <tr aria-hidden="true" style={{ height: (rows.length - last) * ROW_H }} />}
        </tbody>
      </table>
      {rows.length === 0 && <p className="py-6 text-center text-sm text-ink-faint">No {filter === "win" ? "winning" : "losing"} trades in this run.</p>}
    </div>
  );

  const cards = (
    <div ref={tableRef} tabIndex={0} role="region" aria-label="List of trades table"
      onScroll={virtual ? (e) => { const el = e.currentTarget; setView({ top: el.scrollTop, height: el.clientHeight }); } : undefined}
      className="min-h-0 flex-1 overflow-y-auto rounded-md border border-border" data-trade-cards="">
      <ul className="divide-y divide-border/60 text-[13px] tabular">
        {virtual && first > 0 && <li aria-hidden="true" style={{ height: first * CARD_H }} />}
        {shown.map((t) => {
          const open = t.exitTime === null;
          const pct = tradeNetPct(t);
          const isSel = sel?.tradeNo === t.tradeNo;
          return (
            <li key={t.tradeNo} data-trade-row={t.tradeNo} aria-selected={isSel} style={virtual ? { height: CARD_H } : undefined}
              onClick={() => onSelect(isSel ? null : String(t.tradeNo))}
              className={`cursor-pointer px-3 py-2 ${isSel ? "bg-state-active" : "active:bg-state-hover"}`}>
              <div className="flex items-baseline gap-2">
                <span className={`inline-block h-3 w-0.5 rounded-full ${open ? "bg-warn" : (t.pnl ?? 0) > 0 ? "bg-up" : (t.pnl ?? 0) < 0 ? "bg-down" : "bg-ink-faint"}`} aria-hidden="true" />
                <span className="text-ink-faint">#{t.tradeNo}</span>
                <span className="rounded bg-surface-2 px-1.5 text-[11px] text-ink-muted">{open ? "OPEN" : t.exitReason ?? "—"}</span>
                <span className={`ml-auto font-medium ${signClass(t.pnl)}`}>{t.pnl === null ? "—" : `${t.pnl > 0 ? "+" : ""}${fmtNum(t.pnl)}`}</span>
                <span className={`w-16 text-right ${signClass(pct)}`}>{fmtPct(pct)}</span>
              </div>
              <div className="mt-0.5 flex gap-2 pl-2.5 text-[11px] text-ink-muted">
                <span>{utcMinute(t.entryTime)} → {open ? "open" : utcMinute(t.exitTime).slice(5)}</span>
                <span className="ml-auto">{durationText(held(t))}</span>
              </div>
            </li>
          );
        })}
        {virtual && last < rows.length && <li aria-hidden="true" style={{ height: (rows.length - last) * CARD_H }} />}
      </ul>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-trade-workbench="">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented filled label="Show trades" value={filter} onChange={setFilter}
          options={[
            { value: "all" as const, label: `All ${trades.length}` },
            { value: "win" as const, label: `Winners ${wins}` },
            { value: "loss" as const, label: `Losers ${closed - wins}` },
          ]} />
        <span className="text-xs text-ink-faint max-sm:hidden">One row per exit leg · click a row to inspect it · ↑ ↓ to step</span>
        <div className="ml-auto flex items-center gap-2">{actions}</div>
      </div>
      <div className={`min-h-0 flex-1 ${wide ? "grid grid-cols-[minmax(0,1fr)_260px] gap-2" : "flex flex-col gap-2"}`}>
        {!wide && sel && <TradeInspector t={sel} trades={trades} commissionPct={commissionPct} currency={currency}
          unreliable={withheld.has(sel.tradeNo)} onClose={() => onSelect(null)} onStep={step} compact
          {...(onShowOnChart ? { onShowOnChart } : {})} />}
        {phone ? cards : table}
        {wide && (sel
          ? <TradeInspector t={sel} trades={trades} commissionPct={commissionPct} currency={currency}
              unreliable={withheld.has(sel.tradeNo)} onClose={() => onSelect(null)} onStep={step}
              {...(onShowOnChart ? { onShowOnChart } : {})} />
          : <div className="flex items-center justify-center rounded-md border border-dashed border-border px-6 text-center text-xs text-ink-faint" data-trade-inspector="none">
              Select a trade to inspect its entry, exit, costs and result{onShowOnChart ? ", and to find it on the chart" : ""}.
            </div>)}
      </div>
    </div>
  );
}

/**
 * R25: the inspected trade as one line, for the Overview (a dot clicked on
 * the curve): the same facts as the list's inspector, stepping in trade order.
 */
export function TradeInspectorLine({ selected, trades, commissionPct, currency, excursionAllowance = null, onSelect, onShowOnChart }: {
  selected: string; trades: readonly Trade[]; commissionPct: number | null; currency: string | null;
  excursionAllowance?: ExcursionAllowance | null; onSelect: (key: string | null) => void; onShowOnChart?: (t: Trade) => void;
}) {
  const ordered = useMemo(() => [...trades].sort((a, b) => a.tradeNo - b.tradeNo), [trades]);
  const withheld = useMemo(() => unreliableExcursionLegs(trades, excursionAllowance), [trades, excursionAllowance]);
  const t = ordered.find((x) => String(x.tradeNo) === selected);
  if (!t) return null;
  const step = (d: 1 | -1): void => {
    const at = ordered.indexOf(t);
    const next = ordered[Math.max(0, Math.min(ordered.length - 1, at + d))]!;
    onSelect(String(next.tradeNo));
  };
  return (
    <TradeInspector t={t} trades={trades} commissionPct={commissionPct} currency={currency} unreliable={withheld.has(t.tradeNo)}
      onClose={() => onSelect(null)} onStep={step} compact {...(onShowOnChart ? { onShowOnChart } : {})} />
  );
}

function TradeInspector({ t, trades, commissionPct, currency, unreliable, onClose, onStep, onShowOnChart, compact = false }: {
  t: Trade; trades: readonly Trade[]; commissionPct: number | null; currency: string | null; unreliable: boolean;
  onClose: () => void; onStep: (d: 1 | -1) => void; onShowOnChart?: (t: Trade) => void; compact?: boolean;
}) {
  const open = t.exitTime === null;
  const pct = tradeNetPct(t);
  const fee = commissionPct === null || open ? null : tradeFees(t, commissionPct);
  const siblings = trades.filter((u) => u.entryTime === t.entryTime && u.direction === t.direction).sort((a, b) => a.tradeNo - b.tradeNo);
  const entryNet = siblings.every((u) => u.pnl !== null) ? siblings.reduce((a, u) => a + (u.pnl ?? 0), 0) : null;
  const cur = currency ? ` ${currency}` : "";
  const outcome = open ? "Open" : (t.pnl ?? 0) > 0 ? "Won" : (t.pnl ?? 0) < 0 ? "Lost" : "Breakeven";
  const row = (k: string, v: ReactNode, cls = "text-ink") => (
    <div className="flex items-baseline justify-between gap-3 py-0.5"><dt className="text-ink-muted">{k}</dt><dd className={`tabular ${cls}`}>{v}</dd></div>
  );
  const nav = (
    <div className="flex items-center gap-0.5">
      <button type="button" onClick={() => onStep(-1)} aria-label="Previous trade" title="Previous trade (↑)"
        className="tvc-control flex h-7 w-6 items-center justify-center rounded text-ink-muted hover:text-ink">‹</button>
      <button type="button" onClick={() => onStep(1)} aria-label="Next trade" title="Next trade (↓)"
        className="tvc-control flex h-7 w-6 items-center justify-center rounded text-ink-muted hover:text-ink">›</button>
      <button type="button" onClick={onClose} aria-label="Close the trade inspector" title="Close (Esc)"
        className="tvc-control flex h-7 w-6 items-center justify-center rounded text-ink-muted hover:text-ink">×</button>
    </div>
  );
  const head = (
    <div className="flex items-center gap-1.5 whitespace-nowrap">
      <span className="text-sm font-semibold text-ink">Trade #{t.tradeNo}</span>
      <span className="text-xs capitalize text-ink-muted">{t.direction}</span>
      <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${open ? "bg-warn/15 text-warn" : outcome === "Won" ? "bg-up/15 text-up" : outcome === "Lost" ? "bg-down/15 text-down" : "bg-surface-2 text-ink-muted"}`}>{outcome}</span>
      <div className="ml-auto">{nav}</div>
    </div>
  );
  const show = onShowOnChart && (
    <button type="button" onClick={() => onShowOnChart(t)} data-show-on-chart=""
      className="tvc-control inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs text-ink">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M2 12l4-4 3 3 5-6" /><circle cx="6" cy="8" r="1.2" /></svg>
      Show on chart
    </button>
  );
  if (compact) {
    return (
      <section aria-label={`Trade ${t.tradeNo}`} data-trade-inspector={t.tradeNo}
        className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs tabular">
        <span className="inline-flex items-center gap-1.5">
          <span className="font-semibold text-ink">#{t.tradeNo}</span>
          <span className={`rounded px-1 py-px text-[11px] font-medium ${open ? "bg-warn/15 text-warn" : outcome === "Won" ? "bg-up/15 text-up" : outcome === "Lost" ? "bg-down/15 text-down" : "bg-surface-2 text-ink-muted"}`}>{outcome}</span>
        </span>
        <span><span className="text-ink-muted">In </span>{utcMinute(t.entryTime)} @ {fmtPrice(t.entryPrice)}</span>
        <span><span className="text-ink-muted">Out </span>{open ? "open" : `${utcMinute(t.exitTime)} @ ${fmtPrice(t.exitPrice)} · ${t.exitReason ?? "—"}`}</span>
        <span className={signClass(t.pnl)}>{t.pnl === null ? "—" : `${t.pnl > 0 ? "+" : ""}${fmtNum(t.pnl)}${cur}`} · {fmtPct(pct)}</span>
        {fee !== null && <span><span className="text-ink-muted">Fees </span>{fmtNum(fee)}</span>}
        <span><span className="text-ink-muted">Held </span>{durationText(held(t))}</span>
        <span className="ml-auto inline-flex items-center gap-1">{show}{nav}</span>
      </section>
    );
  }
  return (
    <section aria-label={`Trade ${t.tradeNo}`} data-trade-inspector={t.tradeNo}
      className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-md border border-border bg-surface p-3 text-xs">
      {/* R25 re-review: the header (trade number, ‹ › ×) stays in view while the details scroll. */}
      <div className="sticky -top-3 z-10 -mx-3 -mt-3 bg-surface px-3 pb-1 pt-3">{head}</div>
      <div className={`text-xl font-semibold tabular ${signClass(t.pnl)}`}>
        {t.pnl === null ? "—" : `${t.pnl > 0 ? "+" : ""}${fmtNum(t.pnl)}`}<span className="ml-1 text-xs font-normal text-ink-muted">{currency ?? ""}</span>
        <span className={`ml-2 text-sm ${signClass(pct)}`}>{fmtPct(pct)}</span>
      </div>
      <dl className="divide-y divide-border/60">
        <div className="pb-1.5">
          {row("Entry", utcMinute(t.entryTime))}
          {row("Entry price", fmtPrice(t.entryPrice))}
        </div>
        <div className="py-1.5">
          {row("Exit", open ? "open at the end" : utcMinute(t.exitTime))}
          {row("Exit price", open ? "—" : fmtPrice(t.exitPrice))}
          {row("Signal", open ? "—" : t.exitReason ?? "—")}
          {row("Held", durationText(held(t)))}
        </div>
        <div className="py-1.5">
          {row("Quantity", fmtQty(t.qty))}
          {row("Entry value", `${fmtNum(t.entryPrice * Math.abs(t.qty))}${cur}`)}
          {fee !== null && row("Commission", `${fmtNum(fee)}${cur}`)}
          {row("Cumulative after", t.cumProfit === null ? "—" : `${fmtNum(t.cumProfit)}${cur}`, signClass(t.cumProfit))}
        </div>
        <div className="py-1.5">
          {row("Run-up", unreliable || t.runUpPct === null ? "—" : `+${fmtNum(t.runUpPct)}%`)}
          {row("Adverse", unreliable || t.drawdownPct === null ? "—" : `${fmtNum(-Math.abs(t.drawdownPct))}%`)}
          <p className="pt-0.5 text-[11px] text-ink-faint">{unreliable ? "Not reliably recorded for this leg." : "Bar-based: best and worst price while held, % of entry."}</p>
        </div>
        {siblings.length > 1 && (
          <div className="pt-1.5" data-entry-legs="">
            <div className="pb-1 text-ink-muted">This entry closed in {siblings.length} legs</div>
            {siblings.map((u) => (
              <div key={u.tradeNo} className={`flex justify-between py-0.5 tabular ${u.tradeNo === t.tradeNo ? "text-ink" : "text-ink-muted"}`}>
                <span>#{u.tradeNo} · {u.exitReason ?? (u.exitTime === null ? "open" : "—")}</span>
                <span className={signClass(u.pnl)}>{u.pnl === null ? "—" : fmtNum(u.pnl)}</span>
              </div>
            ))}
            {entryNet !== null && (
              <div className="mt-0.5 flex justify-between border-t border-border/60 pt-1 tabular">
                <span className="text-ink-muted">Entry net</span><span className={signClass(entryNet)}>{fmtNum(entryNet)}{cur}</span>
              </div>
            )}
          </div>
        )}
      </dl>
      {show && <div className="pt-1">{show}</div>}
    </section>
  );
}
