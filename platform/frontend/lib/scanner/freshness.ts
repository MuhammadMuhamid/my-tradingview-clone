import type { RowFreshness, ScreenerRow } from "./types";

/**
 * SCR-01: whether a row's values describe now. The service computes it from
 * the row's own series when the snapshot is served; an older Screener build
 * sends no `freshness`, and then the row is judged by its series' own
 * `stale` flags, which is what this page did before.
 */
export function freshnessOf(row: ScreenerRow): RowFreshness | null {
  if (row.state === "unresolved") return null;
  if (row.freshness) return closedSession(row, row.freshness);
  const stale = Object.values(row.series ?? {}).filter((series) => series.stale).map((series) => series.timeframe);
  return {
    state: stale.length ? "stale" : "current",
    as_of: null,
    stale_timeframes: stale,
    failed_timeframes: [],
    reason: stale.length ? `${stale.join(", ")}: source bar older than two of its bars` : null,
  };
}

/**
 * R20-02: a session market (stock, ETF, FX, metal on an account's own list)
 * stops printing bars when its session closes, so after the close every
 * series is "older than two of its bars" without anything being wrong. When
 * the Platform says the session is closed now and no read failed, the row
 * says "closed" with the session's own reason, not "stale". A failed read
 * stays "failed": a closed market does not excuse a broken feed.
 */
/**
 * The longest a closed session plausibly lasts (a weekend plus a holiday).
 * The Platform states open/closed, not when the market closed, so data older
 * than this is called stale even while closed: a feed that stopped before the
 * close must not hide behind it (review L2).
 */
export const CLOSED_SESSION_MAX_MS = 4 * 24 * 3_600_000;

function closedSession(row: ScreenerRow, freshness: RowFreshness, now = Date.now()): RowFreshness {
  const session = row.market?.session;
  if (freshness.state !== "stale" || !session || session.open !== false || freshness.failed_timeframes.length
    || freshness.as_of === null || now - freshness.as_of > CLOSED_SESSION_MAX_MS) {
    return freshness;
  }
  return { ...freshness, state: "closed",
    reason: `Market closed${session.reason ? ` (${session.reason})` : ""}; the values are from the last session's bars.` };
}

/** Current, or a closed session's latest values (nothing newer exists to read). */
export function isCurrent(row: ScreenerRow): boolean {
  const state = freshnessOf(row)?.state;
  return state === "current" || state === "closed";
}

/**
 * Stale or failed rows are never ranked with current ones: whatever the sort,
 * current rows come first, then rows showing last valid values, then rows
 * that did not resolve. The order within each group is the sort's.
 */
export function currentFirst<T>(items: readonly T[], rowOf: (item: T) => ScreenerRow): { current: T[]; notCurrent: T[]; unresolved: T[] } {
  const current: T[] = [];
  const notCurrent: T[] = [];
  const unresolved: T[] = [];
  for (const item of items) {
    const row = rowOf(item);
    if (row.state === "unresolved") unresolved.push(item);
    else if (isCurrent(row)) current.push(item);
    else notCurrent.push(item);
  }
  return { current, notCurrent, unresolved };
}

/** The words a stale cell's hover gives, from its own series. */
export function seriesStaleWords(series: { failure?: { reason: string } | null; reason?: string | null }): string {
  if (series.failure) return `STALE — latest read failed: ${series.failure.reason}; showing the last valid value`;
  if (series.reason) return `STALE — ${series.reason}; showing the last valid value`;
  return "STALE — source bar is older than 2x its timeframe";
}
