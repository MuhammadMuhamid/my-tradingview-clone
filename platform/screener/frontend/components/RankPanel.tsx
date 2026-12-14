"use client";

import { rankableSpecs, type Criterion } from "@/lib/ranking";
import { GROUPS, type ColumnSpec } from "@/lib/columns";

interface Props {
  specs: ColumnSpec[];
  criteria: Criterion[];
  onChange: (next: Criterion[]) => void;
  onClose: () => void;
}

export function RankPanel({ specs, criteria, onChange, onClose }: Props) {
  const available = rankableSpecs(specs);
  const chosen = new Map(criteria.map((c) => [c.id, c]));

  const toggle = (id: string) =>
    onChange(
      chosen.has(id)
        ? criteria.filter((c) => c.id !== id)
        // New criteria go on the end, so the list reads in the order you picked.
        : [...criteria, { id, dir: 1 as const }],
    );

  const flip = (id: string) =>
    onChange(criteria.map((c) => (c.id === id ? { ...c, dir: (c.dir === 1 ? -1 : 1) as 1 | -1 } : c)));

  return (
    <aside className="w-80 shrink-0 overflow-y-auto border-l border-[var(--color-line)] bg-[var(--color-surface-2)] p-3 text-xs">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-semibold uppercase tracking-wide">Rank by</h2>
        <div className="flex gap-2">
          <button
            className="rounded border border-[var(--color-line)] px-2 py-0.5 hover:bg-[var(--color-surface-3)]"
            onClick={() => onChange([])}
          >
            Clear
          </button>
          <button
            className="rounded border border-[var(--color-line)] px-2 py-0.5 hover:bg-[var(--color-surface-3)]"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>

      <p className="mb-3 text-[10px] leading-tight text-[var(--color-ink-dim)]">
        Every column you pick is ranked across the watchlist and the ranks averaged, so all of them
        move a coin — a plain multi-column sort would only ever use the first. ↑ puts high values
        first, ↓ low. Sort the Rank column itself to flip the whole table top-to-bottom.
        This orders current state; it does not predict price.
      </p>

      {criteria.length > 0 && (
        <section className="mb-4">
          <h3 className="mb-1 font-semibold text-[var(--color-ink-dim)]">
            Selected ({criteria.length})
          </h3>
          {criteria.map((c) => {
            const spec = available.find((s) => s.id === c.id);
            if (!spec) return null;
            return (
              <div key={c.id} className="mb-1 flex items-center gap-1">
                <button
                  onClick={() => flip(c.id)}
                  title={c.dir === 1 ? "High values first" : "Low values first"}
                  className="w-6 rounded border border-[var(--color-line)] hover:bg-[var(--color-surface-3)]"
                >
                  {c.dir === 1 ? "↑" : "↓"}
                </button>
                <span className="flex-1 truncate">
                  <span className="text-[var(--color-ink-dim)]">{spec.group} · </span>
                  {spec.header}
                </span>
                <button
                  onClick={() => toggle(c.id)}
                  title="Remove from the ranking"
                  className="rounded border border-[var(--color-line)] px-1 hover:bg-[var(--color-surface-3)]"
                >
                  ×
                </button>
              </div>
            );
          })}
        </section>
      )}

      {GROUPS.filter((g) => g !== "Rank").map((group) => {
        const inGroup = available.filter((s) => s.group === group);
        if (inGroup.length === 0) return null;
        return (
          <section key={group} className="mb-3">
            <h3 className="mb-1 font-semibold text-[var(--color-ink-dim)]">{group}</h3>
            <div className="flex flex-wrap gap-1">
              {inGroup.map((spec) => (
                <button
                  key={spec.id}
                  onClick={() => toggle(spec.id)}
                  title={spec.title ?? spec.header}
                  className={`rounded border px-1.5 py-0.5 ${
                    chosen.has(spec.id)
                      ? "border-[var(--color-pos)] bg-[rgba(13,148,136,0.25)]"
                      : "border-[var(--color-line)] hover:bg-[var(--color-surface-3)]"
                  }`}
                >
                  {spec.header}
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </aside>
  );
}
