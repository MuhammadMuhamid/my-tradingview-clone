"use client";

import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { Fragment, useEffect, useMemo, useState } from "react";

import {
  COLUMNS, GROUPS, GROUP_INDICATOR, RANK_COLUMN, subgroupsOf,
  type ColumnSpec, type GroupName,
} from "@/lib/columns";
import { rankRows, type Criterion, type RankResult } from "@/lib/ranking";
import { TIMEFRAMES, rowNotCurrent } from "@/lib/types";
import type { IndicatorKey, ScreenerRow, Snapshot } from "@/lib/types";
import { Cell } from "./Cell";
import { RowDetail } from "./RowDetail";
import { applyFilters, type Filters } from "./FilterPanel";

interface Props {
  snapshot: Snapshot;
  filters: Filters;
  hiddenGroups: Set<string>;
  /** Collapsed bands, keyed `"<group>/<subgroup>"`. */
  hiddenSubgroups: Set<string>;
  /** Show the secondary columns each group hides by default. */
  showExtras: boolean;
  /** Columns the composite rank averages. Empty = no Rank column at all. */
  criteria: Criterion[];
  onRemoveSymbol: (symbol: string) => void;
  onToggleGroup: (group: string) => void;
  onToggleSubgroup: (key: string) => void;
  onTimeframeChange: (indicator: IndicatorKey, timeframe: string) => void;
  busy: boolean;
}

/** A row carrying its composite rank, so the sorted model sees it change. */
type RankedRow = ScreenerRow & { rank?: number | null; rankNote?: string };

/** Hover text for a Rank cell: what went into it, and what was missing. */
function rankNote(result: RankResult | undefined): string | undefined {
  if (!result) return undefined;
  const lines = result.parts.map(
    (p) => `${p.group} ${p.header}: ${p.pct === null ? "—" : Math.round(p.pct * 100)}`,
  );
  const missing = result.total - result.used;
  return [
    `Average of ${result.used} of ${result.total} columns`,
    missing > 0 ? `${missing} had no value and were left out` : null,
    ...lines,
  ].filter(Boolean).join("\n");
}

export function ScreenerTable({
  snapshot,
  filters,
  hiddenGroups,
  hiddenSubgroups,
  criteria,
  onRemoveSymbol,
  showExtras,
  onToggleGroup,
  onToggleSubgroup,
  onTimeframeChange,
  busy,
}: Props) {
  // 24h change leads the sort. The old default was the strategy checklist's
  // Bull %, and that column no longer exists.
  const [sorting, setSorting] = useState<SortingState>([{ id: "change_24h", desc: true }]);
  const [expanded, setExpanded] = useState<string | null>(null);

  /**
   * Picking criteria sorts by Rank; clearing them hands the sort back.
   *
   * Without this, selecting columns to rank by would compute a Rank column and
   * leave the table in whatever order it was already in — the ranking would be
   * visible but not applied, which is not what "rank by these" means.
   */
  const ranking = criteria.length > 0;
  useEffect(() => {
    setSorting((prev) => {
      const onRank = prev[0]?.id === "rank";
      if (ranking && !onRank) return [{ id: "rank", desc: true }];
      if (!ranking && onRank) return [{ id: "change_24h", desc: true }];
      return prev;
    });
  }, [ranking]);

  /**
   * Filter, then rank, and carry the rank **on the row**.
   *
   * The rank has to live in the data rather than in a lookup the column's
   * accessor closes over. TanStack memoises the sorted row model on the data
   * array and the sorting state; changing an accessor behind its back leaves
   * that model untouched, so the table kept the previous ordering while showing
   * the new numbers — rows visibly out of order against their own Rank column.
   * A new row object per rank change invalidates it properly.
   *
   * Ranked over the filtered rows, not the whole watchlist: the percentile is
   * "where this coin sits among the ones on screen", which is what you are
   * looking at.
   */
  const rows = useMemo<RankedRow[]>(() => {
    const filtered = applyFilters(
      snapshot.rows, COLUMNS, filters, (spec, row) => spec.accessor(row),
    );
    if (criteria.length === 0) return filtered;
    const ranks = rankRows(filtered, COLUMNS, criteria);
    return filtered.map((row) => ({
      ...row,
      rank: ranks.get(row.symbol)?.score ?? null,
      rankNote: rankNote(ranks.get(row.symbol)),
    }));
  }, [snapshot.rows, filters, criteria]);

  /** COLUMNS plus the Rank column, which only exists while criteria are set. */
  const allSpecs = useMemo<ColumnSpec[]>(() => {
    if (criteria.length === 0) return COLUMNS;
    const rank: ColumnSpec = {
      ...RANK_COLUMN,
      accessor: (row) => (row as RankedRow).rank ?? null,
    };
    const head = COLUMNS.filter((s) => s.group === "Symbol");
    return [...head, rank, ...COLUMNS.filter((s) => s.group !== "Symbol")];
  }, [criteria.length]);

  /**
   * Visibility rather than removal.
   *
   * Filtering collapsed columns out of the column list dropped them from the
   * table model entirely, which silently killed any sort applied to one.
   * Keeping every
   * column defined and toggling `columnVisibility` means a hidden column can
   * still order the rows.
   */
  const columnVisibility = useMemo(
    () =>
      Object.fromEntries(
        allSpecs.map((s) => [
          s.id,
          !hiddenGroups.has(s.group)
            && !(s.subgroup && hiddenSubgroups.has(`${s.group}/${s.subgroup}`))
            && (showExtras || !s.hiddenByDefault),
        ]),
      ),
    [allSpecs, hiddenGroups, hiddenSubgroups, showExtras],
  );

  const specs = useMemo(
    () => allSpecs.filter((s) => columnVisibility[s.id]),
    [allSpecs, columnVisibility],
  );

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

  const columns = useMemo<ColumnDef<ScreenerRow>[]>(
    () =>
      allSpecs.map((spec) => ({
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
            note={spec.id === "rank" ? (row.original as RankedRow).rankNote : undefined}
          />
        ),
      })),
    [allSpecs, seriesFor],
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, columnVisibility },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getRowId: (row) => row.symbol,
  });

  const visibleGroups = GROUPS;
  const colCount = specs.length;
  // OWNER17:SCR-01 — stale/failed rows are never ranked with current ones:
  // current rows first, then not-current, then unresolved; each in sort order.
  const sortedRows = table.getRowModel().rows;
  const displayRows = [
    ...sortedRows.filter((r) => r.original.state !== "unresolved" && !rowNotCurrent(r.original)),
    ...sortedRows.filter((r) => rowNotCurrent(r.original)),
    ...sortedRows.filter((r) => r.original.state === "unresolved"),
  ];

  return (
    <div className="relative flex-1 overflow-auto">
      <table className="dense w-full border-collapse">
        <thead className="sticky top-0 z-3 bg-[var(--color-surface-2)]">
          {/* Group header row: collapse toggle + per-indicator timeframe selector. */}
          <tr>
            {visibleGroups.map((group) => {
              const groupSpecs = specs.filter((s) => s.group === group);
              const hidden = hiddenGroups.has(group);
              const indicator = GROUP_INDICATOR[group as GroupName];
              // Rank has no columns until criteria are picked, and a group with
              // nothing in it must not claim a header cell.
              if (groupSpecs.length === 0 && !hidden) return null;
              if (hidden) {
                return (
                  <th
                    key={group}
                    className={group === "Symbol" ? "sticky-col text-left" : "text-left"}
                  >
                    <button
                      onClick={() => onToggleGroup(group)}
                      className="text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                      title={`Expand ${group}`}
                    >
                      ▸ {group}
                    </button>
                  </th>
                );
              }
              if (groupSpecs.length === 0) return null;
              return (
                <th
                  key={group}
                  colSpan={groupSpecs.length}
                  className={`border-l border-[var(--color-line)] text-left ${
                    group === "Symbol" ? "sticky-col" : ""
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <button
                      onClick={() => onToggleGroup(group)}
                      className="hover:text-[var(--color-ink-dim)]"
                      title={`Collapse ${group}`}
                    >
                      ▾ {group}
                    </button>
                    {subgroupsOf(group).map((band) => {
                      const key = `${group}/${band}`;
                      const folded = hiddenSubgroups.has(key);
                      return (
                        <button
                          key={band}
                          onClick={() => onToggleSubgroup(key)}
                          title={`${folded ? "Show" : "Hide"} the ${band} columns in ${group}`}
                          className={`rounded border border-[var(--color-line)] px-1 text-[11px] ${
                            folded
                              ? "text-[var(--color-ink-dim)]"
                              : "bg-[var(--color-surface-3)]"
                          }`}
                        >
                          {folded ? "▸" : "▾"} {band}
                        </button>
                      );
                    })}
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
                        className="rounded border border-[var(--color-line)] bg-[var(--color-surface)] px-1 text-[11px]"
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
              const spec = allSpecs.find((s) => s.id === header.id)!;
              const sorted = header.column.getIsSorted();
              return (
                <th
                  key={header.id}
                  onClick={header.column.getToggleSortingHandler()}
                  title={spec.title ?? spec.header}
                  className={`cursor-pointer select-none text-right font-medium text-[var(--color-ink-dim)] hover:text-[var(--color-ink)] ${
                    spec.group === "Symbol" ? "sticky-col text-left" : ""
                  }`}
                >
                  {flexRender(header.column.columnDef.header, header.getContext())}
                  {sorted === "asc" ? " ▲" : sorted === "desc" ? " ▼" : ""}
                </th>
              );
            })}
          </tr>
        </thead>

        <tbody>
          {displayRows.map((row) => {
            const data = row.original;
            const isOpen = expanded === data.symbol;

            if (data.state === "unresolved") {
              return (
                <tr key={data.symbol} className="text-[var(--color-ink-dim)]">
                  <td className="sticky-col">
                    {data.symbol}
                    <button
                      onClick={() => onRemoveSymbol(data.symbol)}
                      title={`Remove ${data.symbol} from the watchlist`}
                      className="ml-1 hover:text-[var(--color-neg)]"
                    >
                      ×
                    </button>
                  </td>
                  <td colSpan={colCount - 1} className="italic" title={data.note ?? ""}>
                    unresolved — {data.note}
                  </td>
                </tr>
              );
            }

            return (
              <Fragment key={data.symbol}>
                <tr
                  className="hover:bg-[var(--color-surface-2)]"
                  onClick={() => setExpanded(isOpen ? null : data.symbol)}
                >
                  {row.getVisibleCells().map((cell) => {
                    const spec = allSpecs.find((s) => s.id === cell.column.id)!;
                    if (spec.id === "symbol") {
                      return (
                        <td key={cell.id} className="sticky-col font-medium">
                          <span className="mr-1 text-[var(--color-ink-dim)]">
                            {isOpen ? "▾" : "▸"}
                          </span>
                          {data.symbol.replace("/USDT", "")}
                          {rowNotCurrent(data) && (
                            <span tabIndex={0} className="ml-1 text-[10px] uppercase text-[var(--color-ink-dim)]"
                              title={data.freshness?.reason ?? "a series is stale"}
                              aria-label={`${data.freshness?.state ?? "stale"}: ${data.freshness?.reason ?? "a series is stale"}`}>
                              {data.freshness?.state ?? "stale"}
                            </span>
                          )}
                          {/* Stops the row-expand handler: removing a coin and
                              opening its detail panel are not the same click. */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              onRemoveSymbol(data.symbol);
                            }}
                            title={`Remove ${data.symbol} from the watchlist`}
                            className="remove-symbol ml-1 text-[var(--color-ink-dim)] hover:text-[var(--color-neg)]"
                          >
                            ×
                          </button>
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
                {isOpen && <RowDetail row={data} span={colCount} />}
              </Fragment>
            );
          })}
        </tbody>
      </table>

      {table.getRowModel().rows.length === 0 && (
        <p className="p-6 text-sm text-[var(--color-ink-dim)]">
          No rows match the active filters.
        </p>
      )}
    </div>
  );
}
