"use client";
/**
 * CH-04: the two controls both pattern studies share — the view, and the
 * per-pattern list with each pattern's count in that view.
 *
 * Selection is the neutral `.tvc-control` chip, declared by `aria-pressed`
 * (contract §4); the per-pattern switch is the shared `Checkbox`.
 */
import type { ReactNode } from "react";
import { Checkbox } from "@/components/ui";
import {
  PATTERN_KIND_TITLE, PATTERN_VIEW_HELP, PATTERN_VIEW_LABEL, PATTERN_VIEWS, viewFor,
  type PatternKind, type PatternTally, type PatternView,
} from "@/lib/patternPresentation";

export function PatternViewChoice({ kind, value, onChange }: {
  kind: PatternKind; value: PatternView; onChange: (next: PatternView) => void;
}) {
  const current = viewFor(kind, value);
  return (
    <div className="space-y-1">
      <div role="group" aria-label={`${PATTERN_KIND_TITLE[kind]} view`} className="flex items-center gap-0.5">
        {PATTERN_VIEWS[kind].map((view) => (
          <button key={view} type="button" aria-pressed={current === view}
            data-pattern-view={view}
            className="tvc-control h-[38px] rounded-md px-3 text-ink"
            onClick={() => onChange(view)}>
            {PATTERN_VIEW_LABEL[view]}
          </button>
        ))}
      </div>
      <p className="text-[11px] leading-4 text-ink-muted">{PATTERN_VIEW_HELP[kind]}</p>
    </div>
  );
}

interface CatalogEntry { id: string; name: string }

/**
 * Catalog rows ordered by how many of each are in the current view, so the
 * patterns actually on the chart lead and their counts are the legend; the
 * rest follow in catalog order. A hidden pattern keeps its count, muted, so
 * switching it off never hides how many there are.
 */
export function PatternChoiceRows<T extends CatalogEntry>({
  kind, catalog, shown, tally, selectedIds, onSelect, allLabel, trailing,
}: {
  kind: PatternKind;
  /** The whole catalog, so selection arithmetic is over every id. */
  catalog: readonly T[];
  /** The catalog rows the search leaves. */
  shown: readonly T[];
  tally: readonly PatternTally[];
  selectedIds: readonly string[] | null;
  onSelect: (next: readonly string[] | null) => void;
  allLabel: string;
  trailing?: (entry: T) => ReactNode;
}) {
  const all = selectedIds === null;
  const selected = new Set(selectedIds ?? []);
  const count = new Map(tally.map((row) => [row.id, row.count]));
  const rank = new Map(tally.map((row, index) => [row.id, index]));
  const ordered = [...shown].sort((a, b) =>
    (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  return (
    <div className="max-h-44 space-y-0.5 overflow-auto" role="group"
      aria-label={kind === "candle" ? "Visible candlestick patterns" : "Visible classical chart patterns"}>
      <label className="flex min-h-11 items-center gap-2.5 sm:min-h-7">
        <Checkbox label={allLabel} checked={all}
          onChange={(checked) => onSelect(checked ? null : [])} />
        <span className="min-w-0 flex-1">{allLabel}</span>
      </label>
      {ordered.map((entry) => {
        const on = all || selected.has(entry.id);
        const n = count.get(entry.id) ?? 0;
        return (
          <label key={entry.id} className="flex min-h-11 items-center gap-2.5 sm:min-h-7"
            data-pattern-row={entry.id}>
            <Checkbox label={entry.name} checked={on} onChange={(checked) => {
              const base = all ? catalog.map((item) => item.id) : [...selected];
              onSelect(checked ? [...new Set([...base, entry.id])] : base.filter((id) => id !== entry.id));
            }} />
            <span className={`min-w-0 flex-1 truncate ${on ? "text-ink" : "text-ink-muted"}`}>{entry.name}</span>
            {n > 0 && (
              <span data-pattern-count="" className="tabular text-ink-muted"
                aria-label={`${n} in view`}>×{n}</span>
            )}
            {trailing?.(entry)}
          </label>
        );
      })}
    </div>
  );
}

/**
 * Says why the chart is empty when the detector found patterns but the view
 * or the per-pattern choices show none — instead of a silent blank chart.
 */
export function PatternViewEmpty({ view, shown, total, loading }: {
  view: PatternView; shown: number; total: number; loading: boolean;
}) {
  if (loading || shown > 0 || total === 0) return null;
  return (
    <p role="status" data-pattern-view-empty="" className="text-[11px] leading-4 text-ink-muted">
      {view === "all"
        ? `None of the ${total} found is switched on below.`
        : `None in the ${PATTERN_VIEW_LABEL[view]} view, or none switched on below — ${total} found in All.`}
    </p>
  );
}
