import type { ColumnSpec } from "./columns";
import type { ScreenerRow } from "./types";

/** One column the ranking reads, and which end of it counts as "first". */
export interface Criterion {
  id: string;
  /** 1 = high values rank first, -1 = low values rank first. */
  dir: 1 | -1;
}

/**
 * Where a category sits on a bull/bear axis.
 *
 * `mixed`, `none` and `neutral` land in the middle rather than being dropped:
 * "the ladder is mixed" is a real, middling reading, not a missing one.
 */
const CATEGORY_VALUE: Record<string, number> = {
  bull: 1, bear: 0, mixed: 0.5, none: 0.5, neutral: 0.5,
  overbought: 1, oversold: 0,
  ranging: 0, transitional: 0.5, trending: 1,
  up: 1, down: 0,
};

const RANKABLE_KINDS = new Set(["number", "signed", "int", "category", "adaptive"]);

/** Columns a criterion may name. Text and price are excluded — neither orders coins. */
export function rankableSpecs(specs: ColumnSpec[]): ColumnSpec[] {
  return specs.filter(
    (s) => RANKABLE_KINDS.has(s.kind) && s.id !== "symbol" && s.group !== "Rank",
  );
}

function numericValue(spec: ColumnSpec, row: ScreenerRow): number | null {
  const raw = spec.accessor(row);
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "boolean") return raw ? 1 : 0;
  const mapped = CATEGORY_VALUE[String(raw).toLowerCase()];
  return mapped === undefined ? null : mapped;
}

/**
 * Percentile of each value within its own column, 0..1, ties sharing the mean
 * rank. Percentile, not the raw number: the criteria are in different units —
 * RSI is 0–100, an EMA distance is a percent that can be ±90, a trend is a word
 * — and averaging those directly would let whichever column happens to have the
 * widest spread decide the whole ordering. Ranking each column first puts every
 * criterion on the same 0–1 footing, so each one carries equal weight.
 */
function percentiles(values: (number | null)[]): (number | null)[] {
  const present = values
    .map((v, i) => ({ v, i }))
    .filter((e): e is { v: number; i: number } => e.v !== null)
    .sort((a, b) => a.v - b.v);

  const out: (number | null)[] = values.map(() => null);
  if (present.length === 0) return out;
  if (present.length === 1) {
    out[present[0].i] = 0.5;
    return out;
  }

  for (let k = 0; k < present.length; ) {
    let end = k;
    while (end + 1 < present.length && present[end + 1].v === present[k].v) end += 1;
    const meanRank = (k + end) / 2;
    const pct = meanRank / (present.length - 1);
    for (let j = k; j <= end; j += 1) out[present[j].i] = pct;
    k = end + 1;
  }
  return out;
}

export interface RankResult {
  /** 0–100, the mean percentile across the criteria this row had a value for. */
  score: number | null;
  /** How many criteria contributed, and how many were asked for. */
  used: number;
  total: number;
  /** Per-criterion percentile, for the cell's hover text. */
  parts: { header: string; group: string; pct: number | null }[];
}

/**
 * Average percentile across the selected columns.
 *
 * Deliberately not a multi-column sort. Sorting by A then B only consults B
 * where A ties, and continuous values almost never tie, so every column after
 * the first would be decoration. Averaging ranks lets all of them move a coin.
 *
 * A row missing a criterion is averaged over the ones it does have, and the
 * cell says so — scoring the gap as zero would push coins down for a blank
 * rather than for a reading.
 *
 * This is an ordering of current indicator state. It is not a probability, it
 * is not calibrated against forward returns, and it says nothing about what
 * price does next.
 */
export function rankRows(
  rows: ScreenerRow[],
  specs: ColumnSpec[],
  criteria: Criterion[],
): Map<string, RankResult> {
  const byId = new Map(specs.map((s) => [s.id, s]));
  const active = criteria
    .map((c) => ({ c, spec: byId.get(c.id) }))
    .filter((e): e is { c: Criterion; spec: ColumnSpec } => e.spec !== undefined);

  const columns = active.map(({ c, spec }) => {
    const pcts = percentiles(rows.map((row) => numericValue(spec, row)));
    return { spec, pcts: c.dir === 1 ? pcts : pcts.map((p) => (p === null ? null : 1 - p)) };
  });

  const out = new Map<string, RankResult>();
  rows.forEach((row, i) => {
    const parts = columns.map(({ spec, pcts }) => ({
      header: spec.header, group: spec.group, pct: pcts[i],
    }));
    const present = parts.filter((p) => p.pct !== null).map((p) => p.pct as number);
    out.set(row.symbol, {
      score: present.length
        ? (present.reduce((a, b) => a + b, 0) / present.length) * 100
        : null,
      used: present.length,
      total: columns.length,
      parts,
    });
  });
  return out;
}
