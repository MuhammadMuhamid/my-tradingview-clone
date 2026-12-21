/**
 * R25: the one response shape every analysis chart is drawn from — a panel
 * (title, plain-language description, exact definition, sources) holding
 * daily series. The frontend's AnalyticsChart draws any panel; nothing here
 * knows about pixels.
 *
 * A series is DAILY (one value per UTC day, `null` where the source has no
 * value that day — a gap is drawn as a gap, never as zero) and is sent as
 * `{ t0, values }` instead of `[time, value]` pairs: full histories run to
 * ~6,500 days and the pairs doubled the payload.
 *
 * Rules held here, not left to each adapter:
 *  - values are only what a source reported, or a stated definitional
 *    formula over ONE source's same-day values (e.g. realized price =
 *    price ÷ MVRV); the formula is in the panel's `definition`;
 *  - a family that cannot be shown is listed in `unavailable` with the
 *    exact reason — never an empty chart.
 */
export type Point = [number, number];
export const DAY_MS = 86_400_000;

export interface DailySeries {
  key: string;
  label: string;
  /** "USD", "count", "%", "ratio", "TH/s", "USD/PH/s/day", or a native asset code ("BTC"). */
  unit: string;
  axis: "left" | "right";
  kind: "line" | "area" | "bar";
  /** price: the asset's price drawn for context (always the right axis). */
  role: "metric" | "price";
  /** A semantic colour where the meaning is up/down (long vs short liquidations); else the categorical palette. */
  /** up/down: signed flow in gain/loss colours (down = magnitude drawn below zero); loss: a signed loss measure (drawdown). */
  tone?: "up" | "down" | "loss";
  /** UTC midnight (epoch ms) of values[0]. */
  t0: number;
  values: Array<number | null>;
}

export interface Panel {
  key: string;
  title: string;
  /** One sentence: what it shows. */
  description: string;
  /** The exact definition and its caveats (shown on demand). */
  definition: string;
  /** Panels sharing a group are one card with a switch between them (e.g. miner revenue · Puell · hashprice). */
  group?: string;
  /** R26: the left-axis area series are drawn stacked (each venue's layer on the ones before it). */
  stacked?: boolean;
  tab?: string;
  logAllowed: boolean;
  /** Initial scale; the reader can switch when logAllowed. */
  scale: "linear" | "log";
  defaultRange: "1M" | "3M" | "6M" | "1Y" | "5Y" | "All";
  refLines?: Array<{ value: number; label: string; axis: "left" | "right" }>;
  series: DailySeries[];
  /** Ids of `sources[]` behind this panel. */
  sources: string[];
}

export interface Unavailable { key: string; title: string; reason: string }

export interface SourceInfo {
  id: string; name: string; url: string;
  /** Visible attribution text the source's terms ask for. */
  attribution: string;
  licence: string;
  fetchedAt: string | null; stale: boolean; note: string | null; error: string | null;
}

/** UTC midnight of a time. */
export const utcDay = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

/** Six significant digits: the charts show three or four; sixteen only cost bytes. */
export function round(value: number): number {
  return Number.isFinite(value) ? Number(value.toPrecision(6)) : value;
}

/**
 * Points → a daily series. Several points on one UTC day: `last` keeps the
 * day's last (levels: price, open interest), `mean` averages them (rates:
 * funding), `sum` adds them (flows: liquidations). Days without a point are null.
 */
export function toDaily(points: readonly Point[], how: "last" | "mean" | "sum" = "last"): { t0: number; values: Array<number | null> } | null {
  const byDay = new Map<number, { sum: number; n: number; last: number }>();
  for (const [t, v] of points) {
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    const d = utcDay(t);
    const cur = byDay.get(d) ?? { sum: 0, n: 0, last: v };
    cur.sum += v; cur.n += 1; cur.last = v;
    byDay.set(d, cur);
  }
  if (byDay.size === 0) return null;
  const days = [...byDay.keys()].sort((a, b) => a - b);
  const t0 = days[0]!, t1 = days[days.length - 1]!;
  const values: Array<number | null> = new Array((t1 - t0) / DAY_MS + 1).fill(null);
  for (const d of days) {
    const c = byDay.get(d)!;
    values[(d - t0) / DAY_MS] = round(how === "sum" ? c.sum : how === "mean" ? c.sum / c.n : c.last);
  }
  return { t0, values };
}

/** A daily series from points, or null when the source gave fewer than two days. */
export function series(meta: Omit<DailySeries, "t0" | "values">, points: readonly Point[],
  how: "last" | "mean" | "sum" = "last"): DailySeries | null {
  const daily = toDaily(points, how);
  if (!daily || daily.values.filter((v) => v !== null).length < 2) return null;
  return { ...meta, ...daily };
}

/** The last day with a value, as YYYY-MM-DD. */
export function lastDay(s: DailySeries): string | null {
  for (let i = s.values.length - 1; i >= 0; i--) {
    if (s.values[i] !== null) return new Date(s.t0 + i * DAY_MS).toISOString().slice(0, 10);
  }
  return null;
}

/** Same-day combination of two point lists (inner join on the UTC day). */
export function joinDaily(a: readonly Point[], b: readonly Point[], f: (x: number, y: number) => number | null): Point[] {
  const right = new Map<number, number>();
  for (const [t, v] of b) right.set(utcDay(t), v);
  const out: Point[] = [];
  for (const [t, v] of a) {
    const w = right.get(utcDay(t));
    if (w === undefined) continue;
    const r = f(v, w);
    if (r !== null && Number.isFinite(r)) out.push([utcDay(t), r]);
  }
  return out;
}

/** Trailing simple mean over `window` consecutive days; a day enters only with a full window. */
export function trailingMean(points: readonly Point[], window: number): Point[] {
  const sorted = [...points].sort((x, y) => x[0] - y[0]);
  const out: Point[] = [];
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i]![1];
    if (i >= window) sum -= sorted[i - window]![1];
    // A full window means `window` consecutive DAYS, not merely `window` points.
    if (i >= window - 1 && sorted[i]![0] - sorted[i - window + 1]![0] === (window - 1) * DAY_MS) out.push([sorted[i]![0], sum / window]);
  }
  return out;
}

/**
 * R25 performance: the same context series (the asset's price) is drawn on up
 * to six panels of one view. It is sent ONCE, under `shared`, and each panel's
 * copy carries `shared: "<key>"` with no values — measured on BTC: Financials
 * 646 KB → ~330 KB, Network 660 KB → ~430 KB before gzip. Only byte-identical
 * copies are folded; anything else is sent as is. Readers call `hydrate`.
 */
export type SharedSeries = Record<string, { t0: number; values: Array<number | null> }>;

export function foldShared<T extends { panels: Panel[] }>(answer: T): T & { shared: SharedSeries } {
  const shared: SharedSeries = {};
  const sig = (s: DailySeries) => `${s.t0}|${s.values.length}|${s.values.join(",")}`;
  const sigs = new Map<string, string>();
  const panels = answer.panels.map((p) => ({ ...p, series: p.series.map((s) => {
    if (s.role !== "price") return s;
    const key = sig(s);
    let name = sigs.get(key);
    if (!name) {
      name = Object.keys(shared).length === 0 ? "price" : `price${Object.keys(shared).length + 1}`;
      sigs.set(key, name);
      shared[name] = { t0: s.t0, values: s.values };
    }
    return { ...s, values: [], shared: name };
  }) }));
  return { ...answer, panels, shared };
}

/** The inverse of `foldShared` (MCP and tests read whole series). */
export function hydrateShared<T extends { panels: Panel[]; shared?: SharedSeries }>(answer: T): T {
  if (!answer.shared || !Array.isArray(answer.panels)) return answer;
  const shared = answer.shared;
  return { ...answer, panels: answer.panels.map((p) => ({ ...p, series: p.series.map((s) => {
    const name = (s as DailySeries & { shared?: string }).shared;
    return name && shared[name] ? { ...s, t0: shared[name]!.t0, values: shared[name]!.values } : s;
  }) })) };
}
