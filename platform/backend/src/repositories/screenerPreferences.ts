import { query } from "../db/pool";

/** R20-02: the Screener views an account can choose (migration 091). */
export const SCREENER_COLUMN_SETS = ["overview", "performance", "technicals", "checklist"] as const;
export type ScreenerColumnSet = typeof SCREENER_COLUMN_SETS[number];

export interface ScreenerPreferences {
  /** One of the account's own watchlists; null = the shared starter list. */
  watchlistId: string | null;
  columnSet: ScreenerColumnSet;
}

const DEFAULTS: ScreenerPreferences = { watchlistId: null, columnSet: "overview" };

export async function getScreenerPreferences(userId: string): Promise<ScreenerPreferences> {
  const { rows } = await query<{ watchlist_id: string | null; column_set: ScreenerColumnSet }>(
    "SELECT watchlist_id::text, column_set FROM screener_preferences WHERE user_id = $1", [userId]);
  const row = rows[0];
  return row ? { watchlistId: row.watchlist_id, columnSet: row.column_set } : { ...DEFAULTS };
}

/**
 * Store the account's choices. A watchlist is accepted only when it belongs to
 * the same account; otherwise nothing is written and null is returned.
 */
export async function setScreenerPreferences(
  userId: string, change: Partial<ScreenerPreferences>,
): Promise<ScreenerPreferences | null> {
  const current = await getScreenerPreferences(userId);
  const next = { ...current, ...change };
  if (next.watchlistId !== null && change.watchlistId !== undefined) {
    const owned = await query("SELECT 1 FROM watchlists WHERE id = $1 AND user_id = $2", [next.watchlistId, userId]);
    if (owned.rowCount === 0) return null;
  }
  await query(
    `INSERT INTO screener_preferences (user_id, watchlist_id, column_set, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET watchlist_id = EXCLUDED.watchlist_id,
       column_set = EXCLUDED.column_set, updated_at = now()`,
    [userId, next.watchlistId, next.columnSet]);
  return next;
}
