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
 *
 * Review L1: one statement. Each field is changed only when given (COALESCE
 * keeps the stored value), so two quick changes of different fields never undo
 * each other, and the ownership check is part of the same statement: a list
 * that is not the account's (or was deleted meanwhile) writes nothing.
 */
export async function setScreenerPreferences(
  userId: string, change: Partial<ScreenerPreferences>,
): Promise<ScreenerPreferences | null> {
  const setList = change.watchlistId !== undefined;
  const listId = change.watchlistId ?? null;
  const { rows } = await query<{ watchlist_id: string | null; column_set: ScreenerColumnSet }>(
    `INSERT INTO screener_preferences (user_id, watchlist_id, column_set, updated_at)
     SELECT $1, CASE WHEN $2::boolean THEN $3::uuid ELSE NULL END, COALESCE($4::text, $5::text), now()
      WHERE $3::uuid IS NULL OR EXISTS (SELECT 1 FROM watchlists WHERE id = $3::uuid AND user_id = $1)
     ON CONFLICT (user_id) DO UPDATE SET
       watchlist_id = CASE WHEN $2::boolean THEN EXCLUDED.watchlist_id ELSE screener_preferences.watchlist_id END,
       column_set = COALESCE($4::text, screener_preferences.column_set),
       updated_at = now()
     RETURNING watchlist_id::text, column_set`,
    [userId, setList, setList ? listId : null, change.columnSet ?? null, DEFAULTS.columnSet]);
  const row = rows[0];
  return row ? { watchlistId: row.watchlist_id, columnSet: row.column_set } : null;
}
