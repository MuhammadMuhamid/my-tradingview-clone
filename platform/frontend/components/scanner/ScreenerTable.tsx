"use client";

import { unresolvedIsExchangeFault, unresolvedSymbolReason } from "@/lib/errorCopy";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  COLUMNS, GROUPS, GROUP_INDICATOR, columnsFor, isNumericKind, rowMarketLabel, rowName, rowTicker, type GroupName,
} from "@/lib/scanner/columns";
import { TIMEFRAMES } from "@/lib/scanner/types";
import type { IndicatorKey, RowFreshness, ScreenerColumnSet, ScreenerRow, Snapshot } from "@/lib/scanner/types";
import { currentFirst, freshnessOf } from "@/lib/scanner/freshness";
import { fmtTime } from "@/lib/scanner/format";
import { Cell } from "./Cell";
import { RowDetail } from "./RowDetail";
import { TickerChip } from "@/components/ui";
import { applyFilters, type Filters } from "./FilterPanel";

interface Props {
  snapshot: Snapshot;
  filters: Filters;
  hiddenGroups: Set<string>;
  /** Show the secondary columns each group hides by default. */
  showExtras: boolean;
  onToggleGroup: (group: string) => void;
  onTimeframeChange: (indicator: IndicatorKey, timeframe: string) => void;
  busy: boolean;
  onRemoveSymbol?: (symbol: string) => void;
  /**
   * The page has already said, once and above the table, that the exchange
   * could not be read for every row. Each row then says so in a few words
   * instead of repeating the full sentence 36 times.
   */
  causeShownAbove?: boolean;
  /** R20-09: shown under the empty-filter line when the page knows why (e.g. the Shariah eligible-only view). */
  emptyNote?: React.ReactNode;
  /** R20-02: which view; "checklist" is the full expert grid (the default before views existed). */
  columnSet?: ScreenerColumnSet;
}

/** The full freshness sentence a not-current row's marker carries. */
function freshnessWords(freshness: RowFreshness): string {
  if (freshness.state === "closed") {
    return `${freshness.reason ?? "Market closed."}${freshness.as_of ? ` Last bar ${fmtTime(freshness.as_of)}.` : ""}`;
  }
  const head = freshness.state === "failed" ? "Latest read failed" : "Stale";
  const asOf = freshness.as_of ? ` as of ${fmtTime(freshness.as_of)}` : "";
  return `${head} — last valid data${asOf}. ${freshness.reason ?? ""}`.trim();
}

/** Group open/closed state, so the header carries a name rather than a verb. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {open ? <path d="M2 4.5L6 8.5l4-4" /> : <path d="M4.5 2l4 4-4 4" />}
    </svg>
  );
}

/** R25 mobile: the purpose views' phone columns. */
const PHONE_COLUMNS: Readonly<Record<string, ReadonlySet<string>>> = {
  // R25 re-review: each purpose view keeps ITS question's columns on a phone; Symbol and Shariah always.
  overview: new Set(["symbol", "price", "change_24h", "shariah"]),
  performance: new Set(["symbol", "change_24h", "change_7d", "change_30d", "shariah"]),
  technicals: new Set(["symbol", "rsi_state_1h", "st_1h", "shariah"]),
};

export function ScreenerTable({
  snapshot,
  filters,
  hiddenGroups,
  showExtras,
  onToggleGroup,
  onTimeframeChange,
  busy,
  onRemoveSymbol,
  causeShownAbove = false,
  columnSet = "checklist",
  emptyNote,
}: Props) {
  const grid = columnSet === "checklist";
  // The MTF checklist is why this screen exists now, so it leads the sort.
  // Confluence Score remains one click away in its own group header.
  const [sorting, setSorting] = useState<SortingState>([{ id: "mtf_bull_pct", desc: true }]);
  const [expanded, setExpanded] = useState<string | null>(null);

  /*
   * R25 (pages review F2): when every row is on one venue the Market column says the same thing
   * thirty times — the venue is the page's market chip instead, and the column is dropped.
   */
  const singleVenue = useMemo(() => new Set(snapshot.rows.map((r) => rowMarketLabel(r))).size <= 1, [snapshot.rows]);
  const specs = useMemo(
    () => columnsFor(columnSet, hiddenGroups, showExtras).filter((s) => !(singleVenue && s.id === "market")),
    [columnSet, hiddenGroups, showExtras, singleVenue],
  );
  /** R25 mobile: in the purpose views a phone keeps the columns that answer "what, how much, may I": the rest drop. */
  const phoneLow = useCallback((id: string) => !grid && !(PHONE_COLUMNS[columnSet]?.has(id) ?? true), [grid, columnSet]);

  /** Which timeframe each single-timeframe indicator's values came from. */
  const tfByIndicator = useMemo(() => {
    const map: Record<string, string> = {};
    for (const [key, spec] of Object.entries(snapshot.indicators)) {
      map[key] = spec.timeframe;
    }
    return map;
  }, [snapshot.indicators]);

  /**
   * Provenance for one cell. Slot-scoped columns take it from the strategy's
   * own per-timeframe series; the few remaining single-timeframe columns take
   * it from that indicator's configured timeframe.
   */
  const seriesFor = useMemo(
    () => (row: ScreenerRow, spec: typeof COLUMNS[number]) => {
      if (spec.slot) return row.strategy?.series?.[spec.slot];
      if (spec.indicator) return row.series[tfByIndicator[spec.indicator]];
      return undefined;
    },
    [tfByIndicator],
  );

  const rows = useMemo(
    () => applyFilters(snapshot.rows, COLUMNS, filters, (spec, row) => spec.accessor(row)),
    [snapshot.rows, filters],
  );

  const columns = useMemo<ColumnDef<ScreenerRow>[]>(
    () =>
      specs.map((spec) => ({
        id: spec.id,
        accessorFn: (row) => spec.accessor(row),
        header: spec.header,
        sortUndefined: "last",
        sortingFn: spec.kind === "text" || spec.kind === "category" ? "alphanumeric" : "basic",
        cell: ({ row }) => (
          <Cell
            spec={spec}
            row={row.original}
            series={seriesFor(row.original, spec)}
            phoneLow={phoneLow(spec.id)}
          />
        ),
      })),
    [specs, seriesFor, phoneLow],
  );

  /*
   * A sort on a column this view does not show is dropped (Overview has no Bull %).
   * Memoized: a new array every render is a new sort every render, and the
   * table's row model (and its auto-reset state updates) then never settles.
   */
  const viewSorting = useMemo(
    () => sorting.filter((sort) => specs.some((spec) => spec.id === sort.id)),
    [sorting, specs],
  );
  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting: viewSorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getRowId: (row) => row.symbol,
  });

  // A view (Overview, Performance, Technicals) is one flat set: no group collapse.
  const visibleGroups = grid ? GROUPS : [];
  const colCount = specs.length;
  /*
   * SCR-01: a stale or failed row is never ranked with current rows. The
   * sort orders each group; current rows always lead, then rows that show
   * their last valid values (marked, with the reason), then unresolved rows.
   */
  /* R25 (pages-5): when the grid is wider than the screen it fades at the edge that has more, so a cut column reads as "scroll". */
  const scrollRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = scrollRef.current; if (!el) return;
    const left = el.scrollLeft > 2; const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);
  useEffect(() => { measure(); window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); });
  const fade = edges.left || edges.right
    ? `linear-gradient(to right, ${edges.left ? "transparent 0, black 24px" : "black 0"}, ${edges.right ? "black calc(100% - 24px), transparent 100%" : "black 100%"})`
    : undefined;
  const sortedRows = table.getRowModel().rows;
  const ordered = currentFirst(sortedRows, (row) => row.original);
  const displayRows = [...ordered.current, ...ordered.notCurrent, ...ordered.unresolved];
  const firstNotCurrent = ordered.notCurrent[0]?.original.symbol;

  return (
    <div ref={scrollRef} onScroll={measure} className="relative flex-1 overflow-auto overflow-x-auto"
      style={fade ? { maskImage: fade, WebkitMaskImage: fade } : undefined}>
      {/* R25 (pages-5): on a phone the cells take a 6px gutter (12px on wider screens), so the purpose views fit 390px. */}
      <table className="dense min-w-max w-full border-collapse max-sm:[&_:is(th,td)]:!px-1.5">
        <thead className="sticky top-0 z-[3] bg-surface">
          {/* Group header row: collapse toggle + per-indicator timeframe selector. */}
          <tr>
            {visibleGroups.map((group) => {
              const groupSpecs = specs.filter((s) => s.group === group);
              const hidden = grid && hiddenGroups.has(group);
              const indicator = GROUP_INDICATOR[group as GroupName];
              if (hidden) {
                return (
                  <th
                    key={group}
                    className={group === "Symbol" ? "sticky-col text-left" : "text-left"}
                  >
                    <button
                      onClick={() => onToggleGroup(group)}
                      className="flex items-center gap-1 text-ink-muted hover:text-ink"
                      title={`Expand ${group}`}
                      aria-expanded={false}
                      aria-label={`Expand the ${group} columns`}
                    >
                      <Chevron open={false} />
                      {group}
                    </button>
                  </th>
                );
              }
              if (groupSpecs.length === 0) return null;
              return (
                <th
                  key={group}
                  colSpan={groupSpecs.length}
                  className={`border-l border-border text-left ${
                    group === "Symbol" ? "sticky-col" : ""
                  }`}
                >
                  <span className="flex items-center gap-2">
                    {/*
                      The group's NAME, with a chevron for its state. These read
                      "Collapse EMA" — an instruction where a column-group label
                      belongs, so the header row of a dense table said what
                      clicking would do four times over and never said what the
                      columns underneath were. The action is still announced,
                      on the control.
                    */}
                    <button
                      onClick={() => onToggleGroup(group)}
                      className="flex items-center gap-1 font-semibold text-ink hover:text-ink-muted"
                      title={`Collapse ${group}`}
                      aria-expanded
                      aria-label={`Collapse the ${group} columns`}
                    >
                      <Chevron open />
                      {group}
                    </button>
                    {indicator && (
                      <select
                        aria-label={`${group} timeframe`}
                        value={snapshot.indicators[indicator]?.timeframe ?? "1h"}
                        disabled={busy}
                        onChange={(e) => onTimeframeChange(indicator, e.target.value)}
                        title={
                          `Timeframe for ${group}. Changing it refetches only the ` +
                          `newly-required (symbol, timeframe) pairs.`
                        }
                        className="rounded border border-border bg-bg px-1 text-[11px]"
                      >
                        {TIMEFRAMES.map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>
                    )}
                  </span>
                </th>
              );
            })}
          </tr>

          {/* Column header row. */}
          <tr>
            {table.getHeaderGroups()[0].headers.map((header) => {
              const spec = specs.find((s) => s.id === header.id)!;
              const sorted = header.column.getIsSorted();
              return (
                <th
                  key={header.id}
                  /* UX-03: the column's explanation is the product's help bubble, so it
                     reaches touch (long press) and keyboard, not only a mouse's native title. */
                  title={spec.title ? undefined : spec.header}
                  data-help={spec.title}
                  aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}
                  /* R22-04: a header aligns with its column (numbers right, text left); only the
                     symbol column is sticky — Market, Price and 24h % used to stick at the left edge too. */
                  className={`select-none font-medium text-ink-muted ${isNumericKind(spec.kind) ? "text-right" : "text-left"} ${
                    spec.id === "symbol" ? "sticky-col" : ""
                  }${phoneLow(spec.id) ? " max-sm:hidden" : ""}`}
                >
                  <button onClick={header.column.getToggleSortingHandler()}
                    className={`cursor-pointer hover:text-ink ${sorted ? "text-ink" : ""}`}
                    aria-label={`Sort by ${spec.header}${sorted ? `, currently ${sorted}` : ""}`}>
                    {flexRender(header.column.columnDef.header, header.getContext())}
                    {sorted === "asc" ? " ↑" : sorted === "desc" ? " ↓" : ""}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>

        <tbody>
          {displayRows.map((row) => {
            const data = row.original;
            const isOpen = expanded === data.symbol;
            const freshness = freshnessOf(data);
            // A closed session's row is ranked as current but still carries its (neutral) marker.
            const notCurrent = freshness !== null && freshness.state !== "current";
            const closed = freshness?.state === "closed";
            const divider = data.symbol === firstNotCurrent ? (
              <tr key={`${data.symbol}-not-current`} data-screener-not-current>
                <td colSpan={colCount} className="border-t border-warn/40 bg-warn/5 text-[11px] text-warn">
                  Not current — {ordered.notCurrent.length} row{ordered.notCurrent.length === 1 ? "" : "s"} below
                  show{ordered.notCurrent.length === 1 ? "s" : ""} the last valid values and {ordered.notCurrent.length === 1 ? "is" : "are"} not
                  ranked with current rows. Hover or focus a row&apos;s marker for the reason.
                </td>
              </tr>
            ) : null;

            if (data.state === "unresolved") {
              return (
                <tr key={data.symbol} className="text-ink-muted">
                  <td className="sticky-col">{rowName(data)}</td>
                  {/*
                    The note is the tooltip, verbatim — a failure that is
                    summarised and then thrown away cannot be reported to
                    anyone. What changed is which of the two the reader meets
                    first; this cell was the provider's own words, 36 rows over.
                  */}
                  <td colSpan={colCount - 1} className="italic" title={data.note ?? ""}>
                    {causeShownAbove
                      ? "not scored yet — the exchange could not be read (see the note above)"
                      : `unresolved — ${unresolvedSymbolReason(data.note)}`}
                    {/* Removing a symbol the exchange simply could not be asked
                        about fixes nothing, and the list is shared. */}
                    {onRemoveSymbol && !unresolvedIsExchangeFault(data.note) && (
                      <button disabled={busy} onClick={() => onRemoveSymbol(data.symbol)}
                        className="ml-3 rounded border border-border px-2 text-down disabled:opacity-50">
                        Remove symbol
                      </button>
                    )}
                  </td>
                </tr>
              );
            }

            return (
              <Fragment key={data.symbol}>
                {divider}
                <tr
                  /* The open row is the selected one: the neutral selection chip (globals.css), never accent. */
                  className="cursor-pointer hover:bg-state-hover"
                  onClick={() => setExpanded(isOpen ? null : data.symbol)}
                  tabIndex={0}
                  aria-expanded={isOpen}
                  data-row-freshness={freshness?.state}
                  aria-label={`${rowName(data)}, ${data.state}${notCurrent ? `, ${freshness!.state}: ${freshness!.reason ?? "not current"}` : ""}. ${isOpen ? "Collapse" : "Expand"} details`}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setExpanded(isOpen ? null : data.symbol);
                    }
                  }}
                >
                  {row.getVisibleCells().map((cell) => {
                    const spec = specs.find((s) => s.id === cell.column.id)!;
                    if (spec.id === "symbol") {
                      return (
                        <td key={cell.id} className="sticky-col font-medium max-sm:[&_[data-ticker-chip]]:px-1.5 max-sm:[&_[data-ticker-chip]]:text-[12.5px]"
                          title={data.market?.instrument_id ? `${rowTicker(data)} · ${rowMarketLabel(data)}`
                            : data.market?.spot ? `${data.symbol} · ${data.market.label ?? data.market.exchange} Spot` : data.symbol}>
                          {/* R22-04: a chevron, not "+" — a plus beside a ticker read as an add button. */}
                          {/* R25 (pages-5): on a phone the whole row is the expand target; the chevron's width goes to the columns. */}
                          <span className="mr-1 inline-block text-ink-muted max-sm:hidden" aria-hidden="true">
                            <Chevron open={isOpen} />
                          </span>
                          {/* R24c: TradingView's ticker chip; the full ticker, never shortened. */}
                          <TickerChip>{rowTicker(data)}</TickerChip>
                          {notCurrent && (
                            /* Visible short state; the reason on the shared help bubble
                               (hover, long press or keyboard focus) and to screen readers. */
                            <span data-row-freshness-marker={freshness!.state} tabIndex={0}
                              className={`ml-1 rounded border px-1 text-[10px] font-normal uppercase ${closed
                                ? "border-border-strong text-ink-muted" : "border-warn/50 text-warn"}`}
                              data-help={freshnessWords(freshness!)} aria-label={freshnessWords(freshness!)}>
                              {freshness!.state}
                            </span>
                          )}
                        </td>
                      );
                    }
                    return (
                      <Fragment key={cell.id}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </Fragment>
                    );
                  })}
                </tr>
                {isOpen && <RowDetail row={data} span={colCount} busy={busy} onRemove={onRemoveSymbol}
                  timeframes={tfByIndicator} />}
              </Fragment>
            );
          })}
        </tbody>
      </table>

      {displayRows.length === 0 && (
        <div className="p-6 text-sm text-ink-muted">
          <p>No rows match the active filters.</p>
          {emptyNote}
        </div>
      )}
    </div>
  );
}
