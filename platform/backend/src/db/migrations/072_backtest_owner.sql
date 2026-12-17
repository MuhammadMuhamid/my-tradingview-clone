-- RESFIN-01: a standard account runs its own single backtests.
--
-- Until now `/api/backtests` was administrator-only, and the reason recorded
-- (PRIV-01 S-10) was that ordinary backtest rows had no owner: every one was
-- the administrator's and the list showed them all. This gives them one, the
-- same way migration 065 gave settings searches theirs.
--
--   owner_user_id  the account that queued the run, from the session, never a
--                  body. Every read, cancel and delete through the Backtest
--                  routes is scoped to it; another account gets 404. NULL on a
--                  row from before this column, on a Stress window and on a
--                  search combination: those stay the administrator's (Stress)
--                  or are read through their search (combinations), as before.
--                  Deleting the account deletes its runs and their trades.
--
-- Additive only; no existing row changes.
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS owner_user_id uuid
  REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS backtests_owner_created_idx
  ON backtests (owner_user_id, created_at DESC) WHERE optimization_run_id IS NULL;

COMMENT ON COLUMN backtests.owner_user_id IS
  'The account that queued this ordinary backtest. Reads, cancel and delete are scoped to it. NULL = the administrator''s (older rows, Stress windows) or a search combination (read through its search).';
