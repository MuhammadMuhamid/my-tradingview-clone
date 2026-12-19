-- 091: R20-02 — each account's own Screener choices (owner V5 mission).
--
-- `watchlist_id`: which of the account's OWN watchlists the Screener scores
-- (NULL = the shared starter list, the table every account had before). The
-- list stays a watchlist: chosen, edited and deleted where every list is; a
-- deleted list falls back to the starter. `column_set`: the table view the
-- account last chose (Overview for an account that never chose).
-- The route checks that the list belongs to the same account before it is
-- stored (repositories/screenerPreferences.ts); the row goes with the account.
--
-- Additive, idempotent. Down: DROP TABLE screener_preferences.
CREATE TABLE IF NOT EXISTS screener_preferences (
  user_id      uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  watchlist_id uuid        REFERENCES watchlists (id) ON DELETE SET NULL,
  column_set   text        NOT NULL DEFAULT 'overview'
               CHECK (column_set IN ('overview', 'performance', 'technicals', 'checklist')),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
